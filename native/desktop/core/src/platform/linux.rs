//! Local Linux measurements and test rigs. Never inspect X11/Wayland content.
use super::{Counters, Issue};
use sha2::{Digest, Sha256};
use std::{
    fs::{self, File},
    io::{self, Read},
    os::{
        linux::net::SocketAddrExt,
        unix::net::{SocketAddr, UnixDatagram},
    },
    path::Path,
};

fn text(path: impl AsRef<Path>, limit: u64) -> Option<String> {
    let mut out = String::new();
    File::open(path)
        .ok()?
        .take(limit)
        .read_to_string(&mut out)
        .ok()?;
    Some(out)
}

pub(super) fn hostname() -> Option<String> {
    Some(
        text("/proc/sys/kernel/hostname", 256)?
            .trim_end_matches('\n')
            .into(),
    )
}

pub(super) fn times() -> Option<Counters> {
    // SAFETY: sysconf takes one constant selector and returns an integer.
    let count = unsafe { libc::sysconf(libc::_SC_NPROCESSORS_ONLN) };
    let cores = u32::try_from(count).ok()?;
    parse_times(&text("/proc/stat", 512)?, cores)
}

fn parse_times(source: &str, cores: u32) -> Option<Counters> {
    let (first, _) = source.split_once('\n')?;
    let mut fields = first.split_ascii_whitespace();
    if cores == 0 || fields.next()? != "cpu" {
        return None;
    }
    // libuv on Linux exposes user, nice, system, idle and hard IRQ.
    let mut next = || fields.next()?.parse::<u64>().ok();
    let (user, nice, kernel, idle, _io_wait, irq) =
        (next()?, next()?, next()?, next()?, next()?, next()?);
    Some(Counters {
        cores,
        ticks: [idle, user, kernel, nice, irq],
    })
}

pub(super) fn memory() -> Option<(u64, u64)> {
    parse_memory(&text("/proc/meminfo", 4096)?)
}

fn parse_memory(source: &str) -> Option<(u64, u64)> {
    let bytes = |key: &str| {
        let raw = source.lines().find_map(|line| line.strip_prefix(key))?;
        raw.trim()
            .strip_suffix(" kB")?
            .parse::<u64>()
            .ok()?
            .checked_mul(1024)
    };
    Some((bytes("MemTotal:")?, bytes("MemAvailable:")?))
}

pub fn power() -> (Option<bool>, Option<u8>) {
    supplies(Path::new("/sys/class/power_supply"))
}

fn supplies(root: &Path) -> (Option<bool>, Option<u8>) {
    let Ok(entries) = fs::read_dir(root) else {
        return (None, None);
    };
    let mut ac = None;
    let mut batteries = 0;
    let mut capacity = None;
    let mut energy = Some((0_u128, 0_u128));
    for entry in entries.flatten() {
        let path = entry.path();
        let attr = |key| text(path.join(key), 128).map(|s| s.trim().to_owned());
        // Do not count the charge level of headsets and other peripherals.
        if attr("scope").as_deref() == Some("Device") {
            continue;
        }
        match attr("type").as_deref() {
            Some("Battery") if attr("present").as_deref() != Some("0") => {
                batteries += 1;
                capacity = attr("capacity")
                    .and_then(|s| s.parse::<u8>().ok())
                    .filter(|n| *n <= 100);
                energy = energy.and_then(|(stored, total)| {
                    let now = attr("energy_now")?.parse::<u64>().ok()?;
                    let full = attr("energy_full")?.parse::<u64>().ok()?;
                    (full > 0 && now <= full)
                        .then_some((stored + now as u128, total + full as u128))
                });
            }
            Some(kind)
                if matches!(kind, "Mains" | "Wireless" | "USB") || kind.starts_with("USB_") =>
            {
                match attr("online").as_deref() {
                    Some("1") => ac = Some(true),
                    Some("0") if ac.is_none() => ac = Some(false),
                    _ => {}
                }
            }
            _ => {}
        }
    }
    // Equal percentages on batteries of different sizes are not additive.
    // Only combine comparable energy measurements, not charge or voltage.
    let battery = if batteries == 1 && capacity.is_some() {
        capacity
    } else {
        energy.and_then(|(now, full)| (full > 0).then(|| ((now * 100 + full / 2) / full) as u8))
    };
    (ac, battery)
}

/// An abstract Unix socket is released by the kernel even if the process dies.
pub struct Claim {
    _socket: UnixDatagram,
}

fn reserve(name: &[u8]) -> Result<Claim, Issue> {
    let addr = SocketAddr::from_abstract_name(name).map_err(|_| Issue::Unavailable)?;
    let socket = UnixDatagram::bind_addr(&addr).map_err(|error| match error.kind() {
        io::ErrorKind::AddrInUse => Issue::Busy,
        _ => Issue::Unavailable,
    })?;
    Ok(Claim { _socket: socket })
}

pub fn claim() -> Result<Claim, Issue> {
    // SAFETY: geteuid has no arguments and returns the caller's effective uid.
    let uid = unsafe { libc::geteuid() };
    let mut name = format!("NekoDesktopNext-v2-{uid}");
    if let Some(root) = std::env::var_os("NEKO_NEXT_HOME") {
        let path = Path::new(&root);
        if !path.is_absolute() {
            return Err(Issue::Invalid);
        }
        let digest = Sha256::digest(root.as_encoded_bytes());
        name.push_str(&format!("-{:x}", digest)[..17]);
    }
    reserve(name.as_bytes())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn proc_fields_match_libuv_in_bytes_and_include_irq() {
        let stats = "cpu  11 12 13 14 15 16 17 18 19 20\ncpu0 11 0 0\n";
        assert_eq!(parse_times(stats, 4).unwrap().ticks, [14, 11, 13, 12, 16]);
        assert!(parse_times(stats, 0).is_none());
        assert!(parse_times("cpu0 1 2 3 4 5 6\n", 1).is_none());
        assert!(parse_times("cpu 1 2 3 4 5", 1).is_none());
        let mem = "MemTotal:       4000 kB\nMemFree: 100 kB\nMemAvailable: 500 kB\n";
        assert_eq!(parse_memory(mem), Some((4_096_000, 512_000)));
        assert_eq!(parse_memory("MemTotal: 50 kB\nMemFree: 5 kB\n"), None);
        assert_eq!(
            parse_memory("MemTotal: 18446744073709551615 kB\nMemAvailable: 4 kB"),
            None
        );
    }

    #[test]
    fn missing_disconnected_and_multiple_supplies_are_not_invented() {
        let root = tempfile::tempdir().unwrap();
        let add = |name: &str, values: &[(&str, &str)]| {
            let dir = root.path().join(name);
            fs::create_dir_all(&dir).unwrap();
            for (key, value) in values {
                fs::write(dir.join(key), value).unwrap();
            }
        };
        let read = || supplies(root.path());
        assert_eq!(read(), (None, None));
        add(
            "headset",
            &[
                ("type", "Battery\n"),
                ("scope", "Device\n"),
                ("capacity", "5\n"),
            ],
        );
        add(
            "bay",
            &[("type", "Battery"), ("present", "0"), ("capacity", "100")],
        );
        add("cable", &[("type", "Mains"), ("online", "0")]);
        assert_eq!(read(), (Some(false), None));
        add("usb", &[("type", "USB_PD"), ("online", "1")]);
        add("first", &[("type", "Battery"), ("capacity", "51\n")]);
        assert_eq!(read(), (Some(true), Some(51)));
        add("second", &[("type", "Battery"), ("capacity", "99")]);
        assert_eq!(read(), (Some(true), None));
        add("first", &[("energy_now", "20"), ("energy_full", "40")]);
        add("second", &[("energy_now", "10"), ("energy_full", "10")]);
        assert_eq!(read(), (Some(true), Some(60)));
    }

    #[test]
    fn abstract_reservation_is_exclusive_and_leaves_no_file() {
        let name = uuid::Uuid::new_v4();
        let first = reserve(name.as_bytes()).unwrap();
        assert!(matches!(reserve(name.as_bytes()), Err(Issue::Busy)));
        drop(first);
        assert!(reserve(name.as_bytes()).is_ok());
    }
}
