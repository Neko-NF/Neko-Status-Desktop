//! An accessible desktop can still belong to a disconnected session.
//! Require both a live unlocked session and the interactive default desktop.
use super::{Foreground, Kernel};
use crate::{model::Scope, privacy::observe};
use std::{
    mem::{size_of, size_of_val},
    path::Path,
    ptr::null_mut,
};
use windows_sys::Win32::{
    Foundation::HWND,
    System::{
        RemoteDesktop::{
            WTS_CURRENT_SERVER_HANDLE, WTS_CURRENT_SESSION, WTS_SESSIONSTATE_UNLOCK, WTSActive,
            WTSFreeMemory, WTSINFOEXW, WTSQuerySessionInformationW, WTSSessionInfoEx,
        },
        StationsAndDesktops::{
            CloseDesktop, DESKTOP_READOBJECTS, GetUserObjectInformationW, OpenInputDesktop,
            UOI_NAME,
        },
        Threading::{
            GetCurrentProcessId, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION,
            QueryFullProcessImageNameW,
        },
    },
    UI::WindowsAndMessaging::{
        GetForegroundWindow, GetWindowTextLengthW, GetWindowTextW, GetWindowThreadProcessId,
    },
};
use zeroize::Zeroizing;

fn session_open(state: i32, flags: i32) -> bool {
    state == WTSActive && flags == WTS_SESSIONSTATE_UNLOCK as i32
}

fn unlocked() -> bool {
    let mut buf = null_mut();
    let mut size = 0;
    // SAFETY: the WTS API allocates a WTSINFOEXW for this fixed selector.
    // Check length and level before accessing only the state flags. No user
    // names or other session contents are copied. Free on all success paths.
    unsafe {
        if WTSQuerySessionInformationW(
            WTS_CURRENT_SERVER_HANDLE,
            WTS_CURRENT_SESSION,
            WTSSessionInfoEx,
            &mut buf,
            &mut size,
        ) == 0
            || buf.is_null()
        {
            return false;
        }
        let data = buf.cast::<WTSINFOEXW>();
        let allowed = size as usize >= size_of::<WTSINFOEXW>()
            && data.is_aligned()
            && (*data).Level == 1
            && session_open(
                (*data).Data.WTSInfoExLevel1.SessionState,
                (*data).Data.WTSInfoExLevel1.SessionFlags,
            );
        WTSFreeMemory(buf.cast());
        allowed
    }
}

fn default_desktop(name: &[u16], bytes: u32) -> bool {
    bytes == 16
        && name.len() >= 8
        && name[7] == 0
        && name[..7]
            .iter()
            .zip(b"Default")
            .all(|(&unit, b)| unit <= 127 && (unit as u8).eq_ignore_ascii_case(b))
}

pub(in super::super) fn locked() -> bool {
    if !unlocked() {
        return true;
    }
    let mut name = [0_u16; 256];
    let mut bytes = 0;
    // SAFETY: request read-only access to a non-inherited desktop handle.
    // The name buffer has the indicated byte capacity. Never switch desktops.
    unsafe {
        let desktop = OpenInputDesktop(0, 0, DESKTOP_READOBJECTS);
        if desktop.is_null() {
            return true;
        }
        let ok = GetUserObjectInformationW(
            desktop,
            UOI_NAME,
            name.as_mut_ptr().cast(),
            size_of_val(&name) as u32,
            &mut bytes,
        );
        CloseDesktop(desktop);
        ok == 0 || !default_desktop(&name, bytes)
    }
}

fn focus() -> Option<(HWND, u32, u32)> {
    let mut pid = 0;
    // SAFETY: HWND is a borrowed reference used only for Win32 queries.
    // Window destruction is permitted by these APIs and causes a failed read.
    let (hwnd, tid, own) = unsafe {
        let hwnd = GetForegroundWindow();
        if hwnd.is_null() {
            return None;
        }
        (
            hwnd,
            GetWindowThreadProcessId(hwnd, &mut pid),
            GetCurrentProcessId(),
        )
    };
    // Never collect our own client (e.g. a connection or account sheet).
    (tid != 0 && pid != 0 && pid != own).then_some((hwnd, pid, tid))
}

fn executable(path: &[u16]) -> Option<String> {
    // A valid-looking basename cannot legitimize an invalid parent path.
    let full = Zeroizing::new(String::from_utf16(path).ok()?);
    if full.ends_with(['/', '\\']) || full.chars().any(char::is_control) {
        return None;
    }
    let path = Path::new(full.as_str());
    if !path.is_absolute() {
        return None;
    }
    let rest = full.strip_prefix(path.components().next()?.as_os_str().to_str()?)?;
    if rest.contains(['<', '>', ':', '"', '|', '?', '*'])
        || rest
            .split(['/', '\\'])
            .any(|part| matches!(part, "." | ".."))
    {
        return None;
    }
    Some(path.file_name()?.to_str()?.to_owned())
}

fn caption(hwnd: HWND, unchanged: impl Fn() -> bool) -> Option<String> {
    if !unchanged() {
        return None;
    }
    // SAFETY: GetWindowTextLengthW returns zero on failure. The caller has
    // excluded this process, so there is no synchronous callback to ourselves.
    let len = unsafe { GetWindowTextLengthW(hwnd) };
    if !(1..=191).contains(&len) {
        // Missing or overlong captions do not cancel a separate screen grant.
        return Some(String::new());
    }
    if !unchanged() {
        return None;
    }
    let mut text = Zeroizing::new([u16::MAX; 193]);
    // SAFETY: the capacity includes the terminator plus an extra unit to
    // detect a growing caption rather than returning a matching truncation.
    let count = unsafe { GetWindowTextW(hwnd, text.as_mut_ptr(), len + 2) };
    if count != len || text[len as usize] != 0 || text[..len as usize].contains(&0) {
        return None;
    }
    String::from_utf16(&text[..len as usize]).ok()
}

pub(in super::super) fn foreground(
    scope: &Scope,
    first: Option<&Foreground>,
) -> Option<Foreground> {
    let before @ (hwnd, pid, tid) = focus()?;
    let id = format!("{hwnd:p}:{pid}:{tid}");
    if first.is_some_and(|prior| prior.id != id) {
        return None;
    }
    let unchanged = || focus() == Some(before);
    // SAFETY: query only the process that owns the observed window.
    let handle = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
    if handle.is_null() {
        return None;
    }
    let process = Kernel(handle);
    let mut path = Zeroizing::new([u16::MAX; 2048]);
    let mut size = path.len() as u32;
    // SAFETY: the process handle is live and size is the UTF-16 capacity.
    if unsafe { QueryFullProcessImageNameW(process.0, 0, path.as_mut_ptr(), &mut size) } == 0 {
        return None;
    }
    if path.get(size as usize) != Some(&0) {
        return None;
    }
    let name = executable(&path[..size as usize])?;
    let data = observe(scope, first, id, name, || caption(hwnd, unchanged))?;
    // Window handles are reusable. Recheck PID and thread identity too.
    unchanged().then_some(data)
}

#[cfg(test)]
mod tests {
    use super::*;
    use windows_sys::Win32::System::RemoteDesktop::{WTS_SESSIONSTATE_LOCK, WTSDisconnected};

    #[test]
    fn disconnected_locked_and_non_default_desktops_are_rejected() {
        let yes = WTS_SESSIONSTATE_UNLOCK as i32;
        assert!(session_open(WTSActive, yes));
        assert!(!session_open(WTSActive, WTS_SESSIONSTATE_LOCK as i32));
        assert!(!session_open(WTSActive, -1));
        assert!(!session_open(WTSDisconnected, yes));
        let check =
            |name: &str, bytes| default_desktop(&name.encode_utf16().collect::<Vec<_>>(), bytes);
        assert!(check("DEFAULT\0", 16));
        assert!(!check("Default\0", 0));
        assert!(!check("DefaultX\0", 16));
        assert!(!check("Winlogon\0", 18));
        assert!(!check("Default", 16));
    }

    #[test]
    fn a_path_never_leaves_the_foreground_reader() {
        let path = r"C:\示例 目录\My Notes.exe";
        assert_eq!(
            executable(&path.encode_utf16().collect::<Vec<_>>()).as_deref(),
            Some("My Notes.exe")
        );
        assert_eq!(executable(&[0xd800]), None);
        assert_eq!(executable(&[42, 0]), None);
        assert_eq!(executable(&[]), None);
        for path in [
            "Editor.exe",
            r"C:\Folder\",
            "C:\\bad\0path\\Visible.exe",
            r"C:\foo|bar\Editor.exe",
            r"C:\..\Editor.exe",
            r"C:\Editor.exe\.",
        ] {
            assert_eq!(executable(&path.encode_utf16().collect::<Vec<_>>()), None);
        }
        let mut bad_parent: Vec<_> = r"C:\Folder\Visible.exe".encode_utf16().collect();
        bad_parent[4] = 0xd800;
        assert_eq!(executable(&bad_parent), None);
    }
}
