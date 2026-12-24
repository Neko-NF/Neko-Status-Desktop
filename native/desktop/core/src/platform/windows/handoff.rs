//! Neko Next shares a session mutex across host implementations. Legacy
//! clients do not know this mutex, so check their fixed names separately.
use super::{Issue, Kernel, Previous, isolated};
use std::{
    mem::{size_of, size_of_val},
    os::windows::ffi::OsStrExt,
    path::Path,
    ptr::{null, null_mut},
};
use windows_sys::{
    Win32::{
        Foundation::{
            ERROR_ALREADY_EXISTS, ERROR_FILE_NOT_FOUND, ERROR_NO_MORE_FILES, ERROR_PATH_NOT_FOUND,
            ERROR_SUCCESS, GetLastError, INVALID_HANDLE_VALUE,
        },
        System::{
            Diagnostics::ToolHelp::{
                CreateToolhelp32Snapshot, PROCESSENTRY32W, Process32FirstW, Process32NextW,
                TH32CS_SNAPPROCESS,
            },
            Registry::{
                HKEY_CURRENT_USER, REG_SZ, RRF_NOEXPAND, RRF_RT_ANY, RRF_RT_REG_SZ,
                RegDeleteKeyValueW, RegGetValueW, RegSetKeyValueW,
            },
            Threading::{CreateMutexW, ReleaseMutex},
        },
    },
    core::{PCWSTR, w},
};

/// The raw kernel handle makes Claim !Send and !Sync. A Windows mutex must
/// be released on the same thread that acquired it.
pub struct Claim(Kernel);
impl Drop for Claim {
    fn drop(&mut self) {
        // SAFETY: reserve returns only the original owner. The kernel handle
        // is closed by its own Drop after ReleaseMutex.
        unsafe {
            ReleaseMutex(self.0.0);
        }
    }
}

fn reserve(name: &str) -> Result<Claim, Issue> {
    let name: Vec<u16> = name.encode_utf16().chain([0]).collect();
    // SAFETY: use the caller's default permissions and a nul-terminated name.
    // Read the last error immediately, before invoking any other Windows API.
    let (raw, status) = unsafe {
        let raw = CreateMutexW(null(), 1, name.as_ptr());
        (raw, GetLastError())
    };
    if raw.is_null() {
        return Err(Issue::Unavailable);
    }
    let mutex = Kernel(raw);
    if status == ERROR_ALREADY_EXISTS {
        // This also rejects recursive acquisition from the same thread.
        return Err(Issue::Busy);
    }
    Ok(Claim(mutex))
}

pub fn claim() -> Result<Claim, Issue> {
    reserve(r"Local\NekoDesktopNext-v2")
}

const RUN: PCWSTR = w!("Software\\Microsoft\\Windows\\CurrentVersion\\Run");
const OWN: PCWSTR = w!("NekoNextRust");
const LEGACY_LOGIN: [&str; 4] = [
    "NekoStatusPresenceAgent",
    "NekoStatusPresenceAgentDev",
    "com.koirin.neko-status",
    "com.koirin.neko-status.dev",
];

fn legacy_image(exe: &[u16]) -> bool {
    // Compare ASCII code points in place. Never retain a process inventory.
    [
        "NekoPresenceAgent.exe",
        "NekoStatus.exe",
        "NekoStatusDev.exe",
    ]
    .iter()
    .any(|key| {
        key.len() == exe.len()
            && key
                .bytes()
                .zip(exe)
                .all(|(want, &have)| have < 128 && (have as u8).eq_ignore_ascii_case(&want))
    })
}

fn legacy_running() -> Option<bool> {
    // SAFETY: a process-only snapshot takes no pointer arguments.
    let raw = unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) };
    if raw == INVALID_HANDLE_VALUE || raw.is_null() {
        return None;
    }
    let snapshot = Kernel(raw);
    // SAFETY: this struct contains only integers and a fixed UTF-16 array.
    // Set dwSize before the first call, keep the snapshot open throughout.
    let mut item: PROCESSENTRY32W = unsafe { std::mem::zeroed() };
    item.dwSize = size_of::<PROCESSENTRY32W>() as u32;
    // SAFETY: valid snapshot and correctly initialized writable row.
    if unsafe { Process32FirstW(snapshot.0, &mut item) } == 0 {
        return None;
    }
    loop {
        let end = item.szExeFile.iter().position(|c| *c == 0)?;
        if legacy_image(&item.szExeFile[..end]) {
            return Some(true);
        }
        // SAFETY: same live snapshot and row. Only normal end-of-list
        // proves absence. Partial enumeration cannot authorize reporting.
        unsafe {
            if Process32NextW(snapshot.0, &mut item) == 0 {
                return (GetLastError() == ERROR_NO_MORE_FILES).then_some(false);
            }
        }
    }
}

fn exists(status: u32) -> Option<bool> {
    match status {
        ERROR_SUCCESS => Some(true),
        ERROR_FILE_NOT_FOUND | ERROR_PATH_NOT_FOUND => Some(false),
        _ => None,
    }
}

fn legacy_login(name: &str) -> Option<bool> {
    let key: Vec<_> = name.encode_utf16().chain([0]).collect();
    // SAFETY: read existence only. The key and value are nul-terminated,
    // the API explicitly permits all three output pointers to be null.
    let status = unsafe {
        RegGetValueW(
            HKEY_CURRENT_USER,
            RUN,
            key.as_ptr(),
            RRF_RT_ANY | RRF_NOEXPAND,
            null_mut(),
            null_mut(),
            null_mut(),
        )
    };
    exists(status)
}

fn prior(running: Option<bool>, login: impl Fn(&str) -> Option<bool>) -> Previous {
    match running {
        Some(true) => return Previous::Running,
        None => return Previous::Unknown,
        Some(false) => {}
    }
    for key in LEGACY_LOGIN {
        match login(key) {
            Some(true) => return Previous::Configured,
            None => return Previous::Unknown,
            Some(false) => {}
        }
    }
    Previous::Clear
}

pub fn previous() -> Previous {
    prior(legacy_running(), legacy_login)
}

const COMMAND_LIMIT: usize = 260;

fn command(path: &Path) -> Result<Vec<u16>, Issue> {
    let mut raw = vec![b'"' as u16];
    if !path.is_absolute() {
        return Err(Issue::Unavailable);
    }
    for unit in path.as_os_str().encode_wide() {
        if unit < 32 || unit == b'"' as u16 {
            return Err(Issue::Unavailable);
        }
        raw.push(unit);
    }
    raw.extend("\" --background\0".encode_utf16());
    if raw.len() > COMMAND_LIMIT {
        return Err(Issue::Unavailable);
    }
    Ok(raw)
}

fn expected() -> Result<Vec<u16>, Issue> {
    if isolated() {
        return Err(Issue::Unavailable);
    }
    command(&std::env::current_exe().map_err(|_| Issue::Unavailable)?)
}

fn configured(expected: &[u16]) -> Result<bool, Issue> {
    let mut value = [0u16; COMMAND_LIMIT];
    let mut size = size_of_val(&value) as u32;
    // SAFETY: both fixed registry strings are nul-terminated. RegGetValueW
    // can write at most the size in bytes of our bounded, aligned array.
    let status = unsafe {
        RegGetValueW(
            HKEY_CURRENT_USER,
            RUN,
            OWN,
            RRF_RT_REG_SZ | RRF_NOEXPAND,
            null_mut(),
            value.as_mut_ptr().cast(),
            &mut size,
        )
    };
    matches_command(status, &value, size, expected)
}

fn matches_command(status: u32, value: &[u16], size: u32, expected: &[u16]) -> Result<bool, Issue> {
    match exists(status) {
        Some(false) => Ok(false),
        Some(true) if size as usize == size_of_val(expected) && value.starts_with(expected) => {
            Ok(true)
        }
        // A different installation or user-managed entry is not ours to edit.
        _ => Err(Issue::Storage),
    }
}

pub fn startup() -> bool {
    expected()
        .and_then(|cmd| configured(&cmd))
        .unwrap_or_default()
}

pub fn set_startup(enabled: bool) -> Result<(), Issue> {
    let cmd = expected()?;
    change(enabled, || configured(&cmd), || write(&cmd, enabled))
}

fn change(
    enabled: bool,
    read: impl Fn() -> Result<bool, Issue>,
    write: impl FnOnce() -> u32,
) -> Result<(), Issue> {
    if read()? == enabled {
        return Ok(());
    }
    if write() != ERROR_SUCCESS || read()? != enabled {
        return Err(Issue::Storage);
    }
    Ok(())
}

fn write(cmd: &[u16], enabled: bool) -> u32 {
    // SAFETY: neither the key, value name nor command is supplied by the
    // renderer. REG_SZ includes its terminator. Delete only the owned value.
    unsafe {
        if enabled {
            RegSetKeyValueW(
                HKEY_CURRENT_USER,
                RUN,
                OWN,
                REG_SZ,
                cmd.as_ptr().cast(),
                size_of_val(cmd) as u32,
            )
        } else {
            RegDeleteKeyValueW(HKEY_CURRENT_USER, RUN, OWN)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn shared_mutex_rejects_reacquisition_and_releases_on_drop() {
        let name = format!(r"Local\Neko-test-{}", uuid::Uuid::new_v4());
        let first = reserve(&name).unwrap();
        assert!(matches!(reserve(&name), Err(Issue::Busy)));
        std::thread::scope(|scope| {
            scope.spawn(|| assert!(matches!(reserve(&name), Err(Issue::Busy))));
        });
        drop(first);
        assert!(reserve(&name).is_ok());
    }

    #[test]
    fn legacy_handoff_checks_exact_images_and_all_four_login_items() {
        let matches = |name: &str| legacy_image(&name.encode_utf16().collect::<Vec<_>>());
        for name in [
            "NekoPresenceAgent.EXE",
            "NEKOSTATUS.exe",
            "NekoStatusDev.exe",
        ] {
            assert!(matches(name));
        }
        assert!(!matches("unrelated.exe"));
        assert!(!matches("NekoStatusDev.exe.bak"));
        assert!(!matches("NekoNextRust.exe"));
        assert_eq!(prior(Some(true), |_| panic!()), Previous::Running);
        assert_eq!(prior(None, |_| panic!()), Previous::Unknown);
        for name in LEGACY_LOGIN {
            assert_eq!(
                prior(Some(false), |key| Some(key == name)),
                Previous::Configured
            );
        }
        assert_eq!(prior(Some(false), |_| exists(5)), Previous::Unknown);
        assert_eq!(
            prior(Some(false), |_| exists(ERROR_FILE_NOT_FOUND)),
            Previous::Clear
        );
    }

    #[test]
    fn login_item_quotes_spaces_and_accepts_no_extra_switches_or_truncation() {
        let path = Path::new(r"C:\程序 目录\NekoNext.exe");
        assert_eq!(
            String::from_utf16(&command(path).unwrap()).unwrap(),
            "\"C:\\程序 目录\\NekoNext.exe\" --background\0"
        );
        for invalid in [
            r"relative.exe",
            "C:\\a\"\n.exe",
            "C:\\x\0.exe",
            &format!(r"C:\{}", "x".repeat(250)),
        ] {
            assert_eq!(command(Path::new(invalid)), Err(Issue::Unavailable));
        }
    }

    #[test]
    fn startup_requires_exact_owner_and_verifies_each_transition() {
        // No registry writes. Compare length, complete path, type and failure codes,
        // then exercise the same state transition used by the real registry adapter.
        let cmd = command(Path::new(r"C:\Fixture\Neko.exe")).unwrap();
        let size = size_of_val(cmd.as_slice()) as u32;
        let read = |status, bytes| matches_command(status, &cmd, bytes, &cmd);
        assert_eq!(read(ERROR_FILE_NOT_FOUND, size), Ok(false));
        assert_eq!(read(ERROR_SUCCESS, size), Ok(true));
        assert_eq!(read(ERROR_SUCCESS, size + 2), Err(Issue::Storage));
        assert_eq!(read(ERROR_SUCCESS, size - 2), Err(Issue::Storage));
        assert_eq!(read(5, size), Err(Issue::Storage));
        let other = command(Path::new(r"D:\Fixture\Neko.exe")).unwrap();
        assert_eq!(
            matches_command(ERROR_SUCCESS, &other, size, &cmd),
            Err(Issue::Storage)
        );

        let enabled = std::cell::Cell::new(false);
        let query = || Ok(enabled.get());
        for target in [true, false] {
            assert_eq!(
                change(target, query, || {
                    enabled.set(target);
                    ERROR_SUCCESS
                }),
                Ok(())
            );
            assert_eq!(change(target, query, || panic!("duplicate write")), Ok(()));
            assert_eq!(
                change(!target, query, || ERROR_SUCCESS),
                Err(Issue::Storage)
            );
            assert_eq!(change(!target, query, || 5), Err(Issue::Storage));
            assert_eq!(
                change(target, || Err(Issue::Storage), || panic!("unknown owner")),
                Err(Issue::Storage)
            );
        }
    }
}
