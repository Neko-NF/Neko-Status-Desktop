//! Session notifications stay live when neither desktop has a visible window.
//! A non-activating top-level HWND also receives power broadcasts.
use crate::{
    model::{Command, Issue},
    service::Client,
};
use std::{
    cell::{Cell, RefCell},
    ptr::{null, null_mut},
};
use windows_sys::{
    Win32::{
        Foundation::{HINSTANCE, HWND, LPARAM, LRESULT, WPARAM},
        System::{
            LibraryLoader::GetModuleHandleW,
            RemoteDesktop::{
                NOTIFY_FOR_THIS_SESSION, WTSRegisterSessionNotification,
                WTSUnRegisterSessionNotification,
            },
        },
        UI::WindowsAndMessaging::{
            CreateWindowExW, DefWindowProcW, DestroyWindow, FindWindowW, MB_ICONERROR, MB_OK,
            MessageBoxW, PBT_APMRESUMEAUTOMATIC, PBT_APMRESUMESUSPEND, PBT_APMSUSPEND,
            PostMessageW, RegisterClassW, UnregisterClassW, WM_APP, WM_CLOSE, WM_ENDSESSION,
            WM_POWERBROADCAST, WM_WTSSESSION_CHANGE, WNDCLASSW, WS_EX_NOACTIVATE, WS_EX_TOOLWINDOW,
            WS_POPUP, WTS_CONSOLE_CONNECT, WTS_CONSOLE_DISCONNECT, WTS_REMOTE_CONNECT,
            WTS_REMOTE_DISCONNECT, WTS_SESSION_LOCK, WTS_SESSION_UNLOCK,
        },
    },
    core::{PCWSTR, w},
};

const TAURI: PCWSTR = w!("NekoNextTauri.SystemEvents");
const NATIVE: PCWSTR = w!("NekoNextNative.SystemEvents");
const REVEAL: u32 = WM_APP + 28;

/// Only the existing native instance understands this signal. The message
/// has no data and cannot start an upload or change permissions.
pub fn wake_native() -> bool {
    // SAFETY: static UTF-16 class and window names. No pointers cross the process.
    unsafe {
        let hwnd = FindWindowW(NATIVE, NATIVE);
        !hwnd.is_null() && PostMessageW(hwnd, REVEAL, 0, 0) != 0
    }
}

pub fn message(text: &str) {
    let text = text.encode_utf16().chain([0]).collect::<Vec<_>>();
    // SAFETY: both arguments are nul-terminated static or local UTF-16 text.
    unsafe {
        MessageBoxW(
            null_mut(),
            text.as_ptr(),
            w!("Neko Next"),
            MB_OK | MB_ICONERROR,
        );
    }
}

#[derive(PartialEq, Debug)]
enum Transition {
    Lock(bool),
    Sleep(bool),
    Shutdown,
}

fn transition(message: u32, arg: u32) -> Option<Transition> {
    match (message, arg) {
        (
            WM_WTSSESSION_CHANGE,
            WTS_SESSION_LOCK | WTS_REMOTE_DISCONNECT | WTS_CONSOLE_DISCONNECT,
        ) => Some(Transition::Lock(true)),
        (WM_WTSSESSION_CHANGE, WTS_SESSION_UNLOCK | WTS_REMOTE_CONNECT | WTS_CONSOLE_CONNECT) => {
            Some(Transition::Lock(false))
        }
        (WM_POWERBROADCAST, PBT_APMSUSPEND) => Some(Transition::Sleep(true)),
        (WM_POWERBROADCAST, PBT_APMRESUMEAUTOMATIC | PBT_APMRESUMESUSPEND) => {
            Some(Transition::Sleep(false))
        }
        (WM_ENDSESSION, arg) if arg != 0 => Some(Transition::Shutdown),
        _ => None,
    }
}

struct Observer {
    hwnd: HWND,
    module: HINSTANCE,
    client: Client,
    asleep: Cell<bool>,
    registered: bool,
    class: PCWSTR,
    reveal: Option<Box<dyn Fn()>>,
}

impl Observer {
    fn receive(&self, command: Transition) {
        match command {
            Transition::Shutdown => {
                self.client.quit(None);
                return;
            }
            Transition::Sleep(asleep) => {
                if self.asleep.replace(asleep) == asleep {
                    return;
                }
                self.client.suspend(asleep);
                if !asleep {
                    return;
                }
            }
            Transition::Lock(locked) => {
                self.client.lock(locked || !self.registered);
                if !locked {
                    return;
                }
            }
        }
        // Discard any password sheet and avoid exposing it on resume.
        let _ = self.client.submit(Command::Hide {});
    }
}

impl Drop for Observer {
    fn drop(&mut self) {
        // SAFETY: both the class and its sole window are owned by this
        // thread. Notifications are unregistered before destroying the HWND.
        unsafe {
            if self.registered {
                WTSUnRegisterSessionNotification(self.hwnd);
            }
            DestroyWindow(self.hwnd);
            UnregisterClassW(self.class, self.module);
        }
    }
}

thread_local! { static OBSERVER: RefCell<Option<Observer>> = const { RefCell::new(None) }; }

unsafe extern "system" fn event_proc(hwnd: HWND, msg: u32, wp: WPARAM, lp: LPARAM) -> LRESULT {
    if msg == WM_CLOSE {
        return 0;
    }
    if msg == REVEAL {
        let _ = OBSERVER.try_with(|slot| {
            if let Ok(borrow) = slot.try_borrow()
                && let Some(watcher) = borrow.as_ref()
                && watcher.hwnd == hwnd
                && let Some(open) = &watcher.reveal
            {
                open();
            }
        });
        return 0;
    }
    if let Some(action) = transition(msg, wp as u32) {
        let _ = OBSERVER.try_with(|slot| {
            if let Ok(borrow) = slot.try_borrow()
                && let Some(watcher) = borrow.as_ref()
                && watcher.hwnd == hwnd
            {
                watcher.receive(action);
            }
        });
    }
    // SAFETY: forward only parameters supplied to the registered WNDPROC.
    unsafe { DefWindowProcW(hwnd, msg, wp, lp) }
}

/// Install once on the UI thread, before opening the first visible form.
/// Keep the observer alive after closing the main window. Call stop on the same thread.
pub fn observe(client: Client, reveal: Option<Box<dyn Fn()>>) -> Result<(), Issue> {
    let name = if reveal.is_some() { NATIVE } else { TAURI };
    // SAFETY: this runs once on the UI thread. The class uses a static name
    // and a static callback. All unused pointers are valid null defaults.
    let (module, hwnd, registered) = unsafe {
        let module = GetModuleHandleW(null());
        if module.is_null() {
            return Err(Issue::Unavailable);
        }
        let class = WNDCLASSW {
            lpfnWndProc: Some(event_proc),
            hInstance: module,
            lpszClassName: name,
            ..std::mem::zeroed()
        };
        if RegisterClassW(&class) == 0 {
            return Err(Issue::Unavailable);
        }
        let hwnd = CreateWindowExW(
            WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW,
            name,
            name,
            WS_POPUP,
            0,
            0,
            0,
            0,
            null_mut(),
            null_mut(),
            module,
            null(),
        );
        if hwnd.is_null() {
            UnregisterClassW(name, module);
            return Err(Issue::Unavailable);
        }
        let registered = WTSRegisterSessionNotification(hwnd, NOTIFY_FOR_THIS_SESSION) != 0;
        (module, hwnd, registered)
    };
    if !registered {
        client.lock(true);
    }
    OBSERVER.with(|slot| {
        slot.replace(Some(Observer {
            hwnd,
            module,
            client,
            asleep: Cell::new(false),
            registered,
            class: name,
            reveal,
        }));
    });
    Ok(())
}

pub fn stop() {
    OBSERVER.with(|slot| {
        slot.take();
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lock_sleep_resume_and_logoff_do_not_depend_on_a_visible_browser() {
        assert_eq!(
            transition(WM_WTSSESSION_CHANGE, WTS_SESSION_LOCK),
            Some(Transition::Lock(true))
        );
        assert_eq!(
            transition(WM_WTSSESSION_CHANGE, WTS_REMOTE_DISCONNECT),
            Some(Transition::Lock(true))
        );
        assert_eq!(
            transition(WM_WTSSESSION_CHANGE, WTS_SESSION_UNLOCK),
            Some(Transition::Lock(false))
        );
        assert_eq!(
            transition(WM_POWERBROADCAST, PBT_APMSUSPEND),
            Some(Transition::Sleep(true))
        );
        assert_eq!(
            transition(WM_POWERBROADCAST, PBT_APMRESUMEAUTOMATIC),
            Some(Transition::Sleep(false))
        );
        assert_eq!(transition(WM_ENDSESSION, 0), None);
        assert_eq!(transition(WM_ENDSESSION, 1), Some(Transition::Shutdown));
    }
}
