#![cfg(windows)]

use crate::config::{is_dev_channel, load_profile, AgentProfile};
use std::{ffi::OsString, io, path::Path};
use winreg::{
    enums::{HKEY_CURRENT_USER, KEY_QUERY_VALUE, KEY_SET_VALUE},
    types::ToRegValue,
    RegKey, RegValue,
};

const RUN: &str = r"Software\Microsoft\Windows\CurrentVersion\Run";

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum Entry {
    Missing,
    Legacy,
    Current,
    Foreign,
}

struct Registration {
    name: &'static str,
    legacy: RegValue,
    current: RegValue,
}

impl Registration {
    fn current() -> io::Result<Self> {
        Ok(Self::new(&std::env::current_exe()?, is_dev_channel()))
    }

    fn new(exe: &Path, dev: bool) -> Self {
        let command = |suffix: &str| {
            let mut raw = OsString::from("\"");
            raw.push(exe);
            raw.push(suffix);
            if dev {
                raw.push(" --channel=dev");
            }
            raw.to_reg_value()
        };
        Self {
            name: if dev {
                "NekoStatusPresenceAgentDev"
            } else {
                "NekoStatusPresenceAgent"
            },
            legacy: command("\" --background"),
            current: command("\" --background --autostart"),
        }
    }

    fn classify(&self, value: io::Result<RegValue>) -> io::Result<Entry> {
        // Compare type and all bytes, including the terminator. A moved
        // installation must never take over another executable's login item.
        match value {
            Ok(raw) if raw == self.legacy => Ok(Entry::Legacy),
            Ok(raw) if raw == self.current => Ok(Entry::Current),
            Ok(_) => Ok(Entry::Foreign),
            Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(Entry::Missing),
            Err(e) => Err(e),
        }
    }

    fn read(&self) -> io::Result<Entry> {
        self.classify(
            RegKey::predef(HKEY_CURRENT_USER)
                .open_subkey_with_flags(RUN, KEY_QUERY_VALUE)
                .and_then(|key| key.get_raw_value(self.name)),
        )
    }

    fn sync(&self, enabled: bool) -> io::Result<()> {
        if !self.read()?.needs_change(enabled)? {
            return Ok(());
        }
        let root = RegKey::predef(HKEY_CURRENT_USER);
        let flags = KEY_QUERY_VALUE | KEY_SET_VALUE;
        let key = if enabled {
            root.create_subkey_with_flags(RUN, flags)?.0
        } else {
            root.open_subkey_with_flags(RUN, flags)?
        };
        let read = || self.classify(key.get_raw_value(self.name));
        if !read()?.needs_change(enabled)? {
            return Ok(());
        }
        let expected = if enabled {
            key.set_raw_value(self.name, &self.current)?;
            Entry::Current
        } else {
            key.delete_value(self.name)?;
            Entry::Missing
        };
        if read()? != expected {
            return Err(io::Error::other("Agent login item changed"));
        }
        Ok(())
    }
}

impl Entry {
    fn needs_change(self, enabled: bool) -> io::Result<bool> {
        match self {
            Self::Foreign if enabled => Err(io::ErrorKind::AlreadyExists.into()),
            Self::Foreign => Ok(false),
            Self::Missing => Ok(enabled),
            Self::Legacy => Ok(true),
            Self::Current => Ok(!enabled),
        }
    }
}

pub fn sync_autostart(profile: &AgentProfile) -> io::Result<()> {
    Registration::current()?.sync(profile.background_enabled && profile.auto_start_enabled)
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum Launch {
    Embedded,
    Background,
    Login,
}

impl Launch {
    fn parse(args: &[String]) -> io::Result<Self> {
        let flag = |name| args.iter().any(|s| s == name);
        match (
            flag("--embedded"),
            flag("--background"),
            flag("--autostart"),
        ) {
            (_, false, false) => Ok(Self::Embedded),
            (false, true, false) => Ok(Self::Background),
            (false, true, true) => Ok(Self::Login),
            _ => Err(io::ErrorKind::InvalidInput.into()),
        }
    }

    fn allowed(
        self,
        profile: Option<&AgentProfile>,
        read: impl FnOnce() -> io::Result<Entry>,
    ) -> io::Result<bool> {
        if self == Self::Embedded {
            return Ok(true);
        }
        let Some(profile) = profile.filter(|p| p.background_enabled) else {
            return Ok(false);
        };
        // Previous releases registered the same argument used for manual
        // background launches. A failed read or an unrecognized command cannot
        // distinguish a manual launch from an older login registration.
        Ok(match (self, read()?) {
            (Self::Login, Entry::Current) | (Self::Background, Entry::Legacy) => {
                profile.auto_start_enabled
            }
            (Self::Background, Entry::Missing | Entry::Current) => true,
            _ => false,
        })
    }
}

pub fn prepare(args: &[String]) -> io::Result<Option<(AgentProfile, bool)>> {
    let launch = Launch::parse(args)?;
    let profile = load_profile()?;
    let allowed = launch.allowed(profile.as_ref(), || Registration::current()?.read())?;
    if let Some(p) = &profile {
        // A stale login command may need removing, even when it cannot run.
        // Never repair or remove an entry using a defaulted profile.
        if allowed || !p.background_enabled || !p.auto_start_enabled {
            if let Err(error) = sync_autostart(p) {
                eprintln!("failed to sync Agent login item: {error}");
            }
        }
    }
    Ok(allowed.then(|| (profile.unwrap_or_default(), launch != Launch::Embedded)))
}

#[cfg(test)]
mod tests {
    use super::*;
    use winreg::enums::{REG_BINARY, REG_EXPAND_SZ};

    #[test]
    fn launch_modes_are_unambiguous() {
        let parse = |args: &str| {
            Launch::parse(
                &args
                    .split_whitespace()
                    .map(String::from)
                    .collect::<Vec<_>>(),
            )
        };
        assert_eq!(parse("agent").unwrap(), Launch::Embedded);
        assert_eq!(
            parse("agent --embedded --channel=dev").unwrap(),
            Launch::Embedded
        );
        assert_eq!(parse("agent --background").unwrap(), Launch::Background);
        assert_eq!(
            parse("agent --background --autostart --channel=dev").unwrap(),
            Launch::Login
        );
        assert!(parse("agent --autostart").is_err());
        assert!(parse("agent --embedded --background").is_err());
    }

    #[test]
    fn only_embedded_can_wait_for_initial_configuration() {
        let disabled = AgentProfile {
            feature_enabled: true,
            publish_enabled: true,
            encrypted_agent_token: "synthetic".into(),
            auto_start_enabled: true,
            ..Default::default()
        };
        for profile in [None, Some(&disabled)] {
            for launch in [Launch::Embedded, Launch::Background, Launch::Login] {
                assert_eq!(
                    launch
                        .allowed(profile, || panic!("unexpected read"))
                        .unwrap(),
                    launch == Launch::Embedded
                );
            }
        }
    }

    #[test]
    fn login_requires_both_permissions_but_manual_background_does_not() {
        for auto in [false, true] {
            let p = AgentProfile {
                background_enabled: true,
                auto_start_enabled: auto,
                ..Default::default()
            };
            let allowed = |launch: Launch, entry| launch.allowed(Some(&p), || Ok(entry)).unwrap();
            assert!(allowed(Launch::Background, Entry::Missing));
            assert!(allowed(Launch::Background, Entry::Current));
            assert!(!allowed(Launch::Background, Entry::Foreign));
            assert_eq!(allowed(Launch::Background, Entry::Legacy), auto);
            assert_eq!(allowed(Launch::Login, Entry::Current), auto);
            assert!(!allowed(Launch::Login, Entry::Missing));
            assert!(!allowed(Launch::Login, Entry::Foreign));
            for mode in [Launch::Background, Launch::Login] {
                assert!(mode
                    .allowed(Some(&p), || Err(io::ErrorKind::PermissionDenied.into()))
                    .is_err());
            }
        }
    }

    #[test]
    fn only_exact_commands_owned_by_this_channel_can_change() {
        let path = Path::new(r"C:\Neko 试用\Agent.exe");
        for dev in [false, true] {
            let reg = Registration::new(path, dev);
            let channel = if dev { " --channel=dev" } else { "" };
            let cmd = |extra: &str| {
                format!(r#""C:\Neko 试用\Agent.exe" --background{extra}{channel}"#).to_reg_value()
            };
            assert_eq!(reg.classify(Ok(cmd(""))).unwrap(), Entry::Legacy);
            assert_eq!(
                reg.classify(Ok(cmd(" --autostart"))).unwrap(),
                Entry::Current
            );
            let mut trailing = cmd("");
            trailing.bytes.extend_from_slice(&[0, 0]);
            let mut binary = cmd("");
            binary.vtype = REG_BINARY;
            let mut expandable = cmd(" --autostart");
            expandable.vtype = REG_EXPAND_SZ;
            for value in [
                cmd(" --extra"),
                trailing,
                binary,
                expandable,
                Registration::new(path, !dev).current,
                Registration::new(Path::new(r"D:\Agent.exe"), dev).legacy,
            ] {
                let entry = reg.classify(Ok(value)).unwrap();
                assert_eq!(entry, Entry::Foreign);
                assert!(!entry.needs_change(false).unwrap());
                assert!(entry.needs_change(true).is_err());
            }
            assert!(reg
                .classify(Err(io::ErrorKind::PermissionDenied.into()))
                .is_err());
        }
        for (entry, enable, disable) in [
            (Entry::Missing, true, false),
            (Entry::Legacy, true, true),
            (Entry::Current, false, true),
        ] {
            assert_eq!(entry.needs_change(true).unwrap(), enable);
            assert_eq!(entry.needs_change(false).unwrap(), disable);
        }
    }
}
