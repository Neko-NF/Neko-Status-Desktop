//! Narrow, synchronous system reads. Scheduling and permissions live in the engine.
//! No platform adapter spawns a process, timer, worker or persistent connection.

use crate::{
    model::{Identity, Issue, Previous, Sample, Scope},
    privacy::{Capture, Foreground, Thumbnail},
};
use sha2::{Digest, Sha256};
use uuid::Uuid;

#[cfg(target_os = "linux")]
mod linux;
#[cfg(target_os = "linux")]
use linux as os;
#[cfg(windows)]
mod windows;
#[cfg(windows)]
use windows as os;

#[cfg(not(any(target_os = "linux", windows)))]
mod os {
    use super::*;
    pub struct Claim {
        _private: (),
    }
    pub fn claim() -> Result<Claim, Issue> {
        Err(Issue::Unavailable)
    }
    pub(super) fn hostname() -> Option<String> {
        None
    }
    pub(super) fn times() -> Option<Counters> {
        None
    }
    pub(super) fn memory() -> Option<(u64, u64)> {
        None
    }
    pub fn power() -> (Option<bool>, Option<u8>) {
        (None, None)
    }
}

pub use os::{Claim, claim, power};
#[cfg(windows)]
pub(crate) use windows::startup_status;
#[cfg(windows)]
pub use windows::{away, previous, set_startup};

#[cfg(not(windows))]
pub fn previous() -> Previous {
    // The legacy agent and its startup keys are Windows-only.
    Previous::Clear
}
#[cfg(not(windows))]
pub fn away() -> bool {
    false
}
#[cfg(not(windows))]
pub(crate) fn startup_status() -> Result<bool, crate::model::StartupProblem> {
    Ok(false)
}

pub fn startup() -> bool {
    startup_status().unwrap_or(false)
}
#[cfg(not(windows))]
pub fn set_startup(_enabled: bool) -> Result<(), Issue> {
    Err(Issue::Unavailable)
}

pub(crate) fn test_profile() -> bool {
    std::env::var_os("NEKO_NEXT_HOME").is_some()
}

fn isolated() -> bool {
    cfg!(test) || test_profile()
}

fn device(name: &str, os: &str, arch: &str, cores: u32, bytes: u64) -> Identity {
    // Do not invent a device binding on failed reads. An empty fingerprint
    // means the protocol must refuse to pair; the local dashboard still works.
    let fingerprint = if name.is_empty() || cores == 0 || bytes == 0 {
        String::new()
    } else {
        let parts = format!("{name}-{os}-{arch}-{cores}-{bytes}");
        format!("{:x}", Sha256::digest(parts.as_bytes()))
    };
    Identity {
        device: if name.is_empty() {
            "本机".into()
        } else {
            name.into()
        },
        fingerprint,
        session: Uuid::new_v4().to_string(),
    }
}

pub fn identity() -> Identity {
    let platform = if cfg!(windows) {
        "win32"
    } else {
        std::env::consts::OS
    };
    let arch = match std::env::consts::ARCH {
        "x86_64" => "x64",
        "aarch64" => "arm64",
        "x86" => "ia32",
        value => value,
    };
    if isolated() {
        return device("Fixture", platform, arch, 8, 17_179_869_184);
    }
    device(
        &os::hostname().unwrap_or_default(),
        platform,
        arch,
        os::times().map_or(0, |v| v.cores),
        os::memory().map_or(0, |(bytes, _)| bytes),
    )
}

struct Counters {
    cores: u32,
    // Cumulative idle, user, kernel (excluding idle), nice and IRQ ticks.
    // GetSystemTimes already accounts for IRQ in kernel time.
    ticks: [u64; 5],
}

impl Counters {
    fn usage(&self, before: &Self) -> Option<f64> {
        if self.cores == 0 || self.cores != before.cores {
            return None;
        }
        let mut total = 0_u64;
        for (now, old) in self.ticks.iter().zip(before.ticks) {
            total = total.checked_add(now.checked_sub(old)?)?;
        }
        let idle = self.ticks[0] - before.ticks[0];
        (total != 0).then(|| ((total - idle) as f64 * 1000.0 / total as f64).round() / 10.0)
    }
}

#[derive(Default)]
pub struct Sampler {
    prior: Option<(u64, Counters)>,
}

impl Sampler {
    pub fn sample(&mut self, at: u64) -> Sample {
        self.observe(at, os::times(), os::memory(), power())
    }

    fn observe(
        &mut self,
        at: u64,
        now: Option<Counters>,
        memory: Option<(u64, u64)>,
        (ac, battery): (Option<bool>, Option<u8>),
    ) -> Sample {
        let cpu = self.prior.as_ref().and_then(|(time, old)| {
            if !(1..15_000).contains(&at.checked_sub(*time)?) {
                return None;
            }
            now.as_ref()?.usage(old)
        });
        self.prior = now.map(|value| (at, value));
        let (total, used) = match memory {
            Some((bytes, free))
                if (1..=9_007_199_254_740_991).contains(&bytes) && free <= bytes =>
            {
                (Some(bytes), Some(bytes - free))
            }
            _ => (None, None),
        };
        Sample {
            at,
            cpu,
            total,
            used,
            ac,
            battery,
        }
    }
}

/// Only the Windows adapter can acquire screen pixels. Isolated instances
/// cannot access the actual foreground, even if called outside the engine.
pub struct Desktop;

pub fn locked() -> bool {
    #[cfg(windows)]
    if !isolated() {
        return windows::locked();
    }
    true
}

impl Capture for Desktop {
    fn locked(&self) -> bool {
        locked()
    }

    fn foreground(&self, scope: &Scope, first: Option<&Foreground>) -> Option<Foreground> {
        #[cfg(windows)]
        if (scope.title || scope.screen) && !locked() {
            return windows::foreground(scope, first);
        }
        #[cfg(not(windows))]
        let _ = (scope, first);
        None
    }

    fn thumbnail(&self) -> Result<Thumbnail, Issue> {
        #[cfg(windows)]
        if !locked() {
            return windows::thumbnail();
        }
        Err(Issue::Unavailable)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn matches_the_registered_node_fingerprint_and_rotates_only_session() {
        // Computed with client/host/platform.ts inputs and node:crypto.
        let fixture = || device("Fixture", "win32", "x64", 8, 17_179_869_184);
        let one = fixture();
        let two = fixture();
        assert_eq!(
            one.fingerprint,
            "c0aaa52662e17ef850a5e047c91a0bfd7741ba109c485f0aff02bcca3037e2fd"
        );
        assert_eq!(one.fingerprint, two.fingerprint);
        assert_ne!(one.session, two.session);
        assert_eq!(Uuid::parse_str(&one.session).unwrap().get_version_num(), 4);
        assert!(device("", "win32", "x64", 8, 32).fingerprint.is_empty());
        assert!(
            device("Example", "win32", "x64", 0, 32)
                .fingerprint
                .is_empty()
        );
        assert!(
            device("Example", "win32", "x64", 8, 0)
                .fingerprint
                .is_empty()
        );
    }

    #[test]
    fn isolated_desktop_refuses_all_capture_and_login_writes() {
        assert_eq!(identity().device, "Fixture");
        assert!(Desktop.locked());
        for title in [true, false] {
            let scope = Scope {
                title,
                screen: true,
                ..Scope::default()
            };
            assert!(Desktop.foreground(&scope, None).is_none());
        }
        assert!(matches!(Desktop.thumbnail(), Err(Issue::Unavailable)));
        assert!(!startup());
        assert_eq!(set_startup(true), Err(Issue::Unavailable));
        assert_eq!(set_startup(false), Err(Issue::Unavailable));
    }

    #[test]
    fn reset_hotplug_staleness_clock_reversal_and_failed_reads_create_gaps() {
        let mut meter = Sampler::default();
        let ticks = |n, cores| {
            Some(Counters {
                cores,
                ticks: [2 * n, n, n, 0, 0],
            })
        };
        let mut read =
            |at, counts| meter.observe(at, counts, Some((400, 100)), (Some(true), Some(81)));
        let first = read(1, ticks(4, 1));
        assert_eq!(
            (first.at, first.cpu, first.total, first.used),
            (1, None, Some(400), Some(300))
        );
        assert_eq!((first.ac, first.battery), (Some(true), Some(81)));
        assert_eq!(read(5_001, ticks(4, 1)).cpu, None);
        assert_eq!(read(10_001, ticks(8, 1)).cpu, Some(50.0));
        assert_eq!(read(15_001, ticks(1, 1)).cpu, None);
        assert_eq!(read(20_001, ticks(4, 2)).cpu, None);
        assert_eq!(read(35_001, ticks(5, 2)).cpu, None);
        assert_eq!(read(40_001, ticks(6, 2)).cpu, Some(50.0));
        assert_eq!(read(39_999, ticks(7, 2)).cpu, None);
        assert_eq!(read(39_999, ticks(9, 2)).cpu, None);
        assert_eq!(read(45_001, None).cpu, None);
        assert_eq!(read(50_001, ticks(10, 2)).cpu, None);
        let invalid = meter.observe(55_001, None, Some((20, 22)), (None, None));
        assert_eq!(
            (
                invalid.cpu,
                invalid.used,
                invalid.total,
                invalid.ac,
                invalid.battery
            ),
            (None, None, None, None, None)
        );
    }

    #[test]
    fn counters_do_not_wrap_or_report_a_partial_reset() {
        let usage = |ticks| {
            Counters { cores: 1, ticks }.usage(&Counters {
                cores: 1,
                ticks: [1, 1, 0, 0, 0],
            })
        };
        assert_eq!(usage([3, 2, 0, 0, 0]), Some(33.3));
        assert_eq!(usage([1, 2, 0, 0, 0]), Some(100.0));
        assert_eq!(usage([2, 1, 0, 0, 0]), Some(0.0));
        assert_eq!(usage([2, 0, 8, 0, 0]), None);
        assert_eq!(usage([2, 2, u64::MAX, 0, 0]), None);
    }

    #[cfg(any(windows, target_os = "linux"))]
    #[test]
    fn reads_system_totals_without_retaining_device_identity() {
        let sample = Sampler::default().sample(1);
        assert!(sample.cpu.is_none());
        assert!(sample.total.is_some_and(|bytes| bytes > 0));
        assert!(sample.used.unwrap() <= sample.total.unwrap());
        assert!(sample.battery.is_none_or(|v| v <= 100));
        assert!(os::times().is_some_and(|v| v.cores > 0));
        assert!(
            serde_json::to_value(sample)
                .unwrap()
                .get("device")
                .is_none()
        );
    }
}
