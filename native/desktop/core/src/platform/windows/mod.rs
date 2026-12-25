//! Windows desktop boundary. The binary runs as the signed-in user.
//! Never elevate rights or ask the UI to supply handles, names or paths.

use super::{Counters, Foreground, Issue, Previous, Thumbnail, isolated};
use std::mem::{MaybeUninit, size_of};
use windows_sys::Win32::{
    Foundation::{CloseHandle, FILETIME, HANDLE},
    Networking::WinSock::{GetHostNameW, WSACleanup, WSADATA, WSAStartup},
    System::{
        Power::{GetSystemPowerStatus, SYSTEM_POWER_STATUS},
        SystemInformation::{
            GetSystemInfo, GetTickCount, GlobalMemoryStatusEx, MEMORYSTATUSEX, SYSTEM_INFO,
        },
        Threading::GetSystemTimes,
    },
    UI::Input::KeyboardAndMouse::{GetLastInputInfo, LASTINPUTINFO},
};

mod desktop;
mod gdi;
mod handoff;
pub(super) use desktop::{foreground, locked};
pub(super) use gdi::thumbnail;
pub(crate) use handoff::startup_status;
pub use handoff::{Claim, claim, previous, set_startup};

/// A uniquely owned kernel object from OpenProcess, CreateMutexW or Toolhelp.
/// Do not use for a borrowed handle, desktop, registry key, HWND or GDI object.
struct Kernel(HANDLE);
impl Drop for Kernel {
    fn drop(&mut self) {
        // SAFETY: every constructor checks the API-specific failure handle.
        unsafe {
            CloseHandle(self.0);
        }
    }
}

pub(super) fn hostname() -> Option<String> {
    let mut api = MaybeUninit::<WSADATA>::uninit();
    let mut name = [0u16; 256];
    // SAFETY: the initialized Winsock reference is balanced in the same block.
    // GetHostNameW accepts a UTF-16 count, including the trailing nul.
    unsafe {
        if WSAStartup(0x0202, api.as_mut_ptr()) != 0 {
            return None;
        }
        let status = GetHostNameW(name.as_mut_ptr(), name.len() as i32);
        WSACleanup();
        if status != 0 {
            return None;
        }
    }
    String::from_utf16(&name[..name.iter().position(|n| *n == 0)?]).ok()
}

fn ticks(time: FILETIME) -> u64 {
    u64::from(time.dwHighDateTime) << 32 | u64::from(time.dwLowDateTime)
}

pub(super) fn times() -> Option<Counters> {
    let mut info = MaybeUninit::<SYSTEM_INFO>::uninit();
    let mut idle = MaybeUninit::<FILETIME>::uninit();
    let mut kernel = MaybeUninit::<FILETIME>::uninit();
    let mut user = MaybeUninit::<FILETIME>::uninit();
    // SAFETY: GetSystemInfo always initializes its sole output. The three
    // FILETIMEs are distinct and read only after successful GetSystemTimes.
    let (cores, idle, kernel, user) = unsafe {
        GetSystemInfo(info.as_mut_ptr());
        if GetSystemTimes(idle.as_mut_ptr(), kernel.as_mut_ptr(), user.as_mut_ptr()) == 0 {
            return None;
        }
        (
            info.assume_init().dwNumberOfProcessors,
            ticks(idle.assume_init()),
            ticks(kernel.assume_init()),
            ticks(user.assume_init()),
        )
    };
    // Windows includes all idle ticks in lpKernelTime.
    Some(Counters {
        cores,
        ticks: [idle, user, kernel.checked_sub(idle)?, 0, 0],
    })
}

pub(super) fn memory() -> Option<(u64, u64)> {
    // SAFETY: MEMORYSTATUSEX consists solely of integers. Initialize its size
    // before the call, then read only the two physical byte counters on success.
    unsafe {
        let mut mem: MEMORYSTATUSEX = std::mem::zeroed();
        mem.dwLength = size_of::<MEMORYSTATUSEX>() as u32;
        (GlobalMemoryStatusEx(&mut mem) != 0).then_some((mem.ullTotalPhys, mem.ullAvailPhys))
    }
}

fn parse_power(line: u8, flags: u8, level: u8) -> (Option<bool>, Option<u8>) {
    let ac = match line {
        0 => Some(false),
        1 => Some(true),
        _ => None,
    };
    // Bit 7 indicates no system battery. 255 is also unknown.
    let battery = (flags & 128 == 0 && level <= 100).then_some(level);
    (ac, battery)
}

pub fn power() -> (Option<bool>, Option<u8>) {
    let mut status = MaybeUninit::<SYSTEM_POWER_STATUS>::uninit();
    // SAFETY: GetSystemPowerStatus fills the exact allocation on success.
    let s = unsafe {
        if GetSystemPowerStatus(status.as_mut_ptr()) == 0 {
            return (None, None);
        }
        status.assume_init()
    };
    parse_power(s.ACLineStatus, s.BatteryFlag, s.BatteryLifePercent)
}

fn idle(now: u32, last: u32) -> bool {
    // GetLastInputInfo and GetTickCount wrap after ~49.7 days. A last
    // event up to one second ahead can be an input timestamp race. Exclude
    // only that window, not the entire upper half of the unsigned range.
    const RACE_MS: u32 = 1_000;
    (300_000..=u32::MAX - RACE_MS).contains(&now.wrapping_sub(last))
}

pub fn away() -> bool {
    if isolated() {
        return false;
    }
    let mut last = LASTINPUTINFO {
        cbSize: size_of::<LASTINPUTINFO>() as u32,
        dwTime: 0,
    };
    // SAFETY: initialized LASTINPUTINFO points to writable stack memory.
    unsafe { GetLastInputInfo(&mut last) != 0 && idle(GetTickCount(), last.dwTime) }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn power_unknown_and_desktop_without_battery_are_distinct() {
        assert_eq!(parse_power(1, 128, 75), (Some(true), None));
        assert_eq!(parse_power(1, 8, 91), (Some(true), Some(91)));
        assert_eq!(parse_power(0, 4, 0), (Some(false), Some(0)));
        assert_eq!(parse_power(255, 255, 255), (None, None));
        assert_eq!(parse_power(1, 0, 101), (Some(true), None));
    }

    #[test]
    fn idle_threshold_is_five_minutes_even_across_tick_wrap() {
        assert!(!idle(300_000, 1));
        assert!(idle(300_001, 1));
        assert!(!idle(100, 101));
        assert!(!idle(10, u32::MAX - 200));
        assert!(idle(10, u32::MAX - 300_000));
    }

    #[test]
    fn a_month_without_input_stays_away_and_wrap_preserves_the_threshold() {
        assert!(idle(30 * 24 * 60 * 60 * 1_000, 0));
        assert!(!idle(250_000, u32::MAX - 49_998));
        assert!(idle(250_000, u32::MAX - 49_999));
        assert!(!idle(u32::MAX - 1, 10));
    }
}
