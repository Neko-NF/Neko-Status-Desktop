//! Power and session messages must arrive even when there is no WebView.
//! A hidden, non-activating top-level window runs on Tauri's existing UI
//! thread. Message-only HWNDs do not receive power broadcasts.
use crate::{Host, window};
use neko_core::{
    model::{Command, Issue},
    service::Client,
};
use std::{
    cell::{Cell, RefCell},
    ptr::{null, null_mut},
};
use tauri::{AppHandle, Manager, WebviewWindow, webview::PlatformWebview};
use webview2_com::{
    Microsoft::Web::WebView2::Win32::{
        COREWEBVIEW2_PROCESS_FAILED_KIND_BROWSER_PROCESS_EXITED,
        COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_EXITED,
        COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_UNRESPONSIVE,
        COREWEBVIEW2_PROCESS_FAILED_KIND_UNKNOWN_PROCESS_EXITED, ICoreWebView2Settings4,
    },
    ProcessFailedEventHandler,
};
use windows_core::Interface;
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
            CreateWindowExW, DefWindowProcW, DestroyWindow, MB_ICONERROR, MB_OK, MessageBoxW,
            PBT_APMRESUMEAUTOMATIC, PBT_APMRESUMESUSPEND, PBT_APMSUSPEND, RegisterClassW,
            UnregisterClassW, WM_CLOSE, WM_ENDSESSION, WM_POWERBROADCAST, WM_WTSSESSION_CHANGE,
            WNDCLASSW, WS_EX_NOACTIVATE, WS_EX_TOOLWINDOW, WS_POPUP, WTS_CONSOLE_CONNECT,
            WTS_CONSOLE_DISCONNECT, WTS_REMOTE_CONNECT, WTS_REMOTE_DISCONNECT, WTS_SESSION_LOCK,
            WTS_SESSION_UNLOCK,
        },
    },
    core::{PCWSTR, w},
};

const CLASS: PCWSTR = w!("NekoNextTauri.SystemEvents");

pub(crate) fn message(text: &str) {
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
            UnregisterClassW(CLASS, self.module);
        }
    }
}

thread_local! { static OBSERVER: RefCell<Option<Observer>> = const { RefCell::new(None) }; }

unsafe extern "system" fn event_proc(hwnd: HWND, msg: u32, wp: WPARAM, lp: LPARAM) -> LRESULT {
    if msg == WM_CLOSE {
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

pub(crate) fn observe(app: &AppHandle) -> Result<(), Issue> {
    let client = app.state::<Host>().client().clone();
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
            lpszClassName: CLASS,
            ..std::mem::zeroed()
        };
        if RegisterClassW(&class) == 0 {
            return Err(Issue::Unavailable);
        }
        let hwnd = CreateWindowExW(
            WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW,
            CLASS,
            CLASS,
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
            UnregisterClassW(CLASS, module);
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
        }));
    });
    Ok(())
}

pub(crate) fn stop() {
    OBSERVER.with(|slot| {
        slot.take();
    });
}

fn harden(web: PlatformWebview, app: AppHandle, label: String) -> windows_core::Result<()> {
    let handler = ProcessFailedEventHandler::create(Box::new(move |_, args| {
        let mut kind = COREWEBVIEW2_PROCESS_FAILED_KIND_UNKNOWN_PROCESS_EXITED;
        if let Some(args) = args {
            // SAFETY: live COM event arguments and one writable enum value.
            let _ = unsafe { args.ProcessFailedKind(&mut kind) };
        }
        if matches!(
            kind,
            COREWEBVIEW2_PROCESS_FAILED_KIND_BROWSER_PROCESS_EXITED
                | COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_EXITED
                | COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_UNRESPONSIVE
                | COREWEBVIEW2_PROCESS_FAILED_KIND_UNKNOWN_PROCESS_EXITED
        ) {
            window::failed(&app, label.clone());
        }
        Ok(())
    }));
    // SAFETY: with_webview runs in the controller's owning apartment.
    // COM interfaces are local and the handler retains no controller handle.
    // WebView2 releases it with this browser generation.
    unsafe {
        let browser = web.controller().CoreWebView2()?;
        let settings = browser.Settings()?;
        settings.SetAreDevToolsEnabled(false)?;
        settings.SetAreDefaultContextMenusEnabled(false)?;
        settings.SetAreDefaultScriptDialogsEnabled(false)?;
        settings.SetIsStatusBarEnabled(false)?;
        let credentials: ICoreWebView2Settings4 = settings.cast()?;
        credentials.SetIsPasswordAutosaveEnabled(false)?;
        credentials.SetIsGeneralAutofillEnabled(false)?;
        browser.add_ProcessFailed(&handler, &mut 0)?;
    }
    Ok(())
}

pub(crate) fn configure(view: &WebviewWindow) -> tauri::Result<()> {
    let app = view.app_handle().clone();
    let label = view.label().to_owned();
    view.with_webview(move |web| {
        if harden(web, app.clone(), label.clone()).is_err() {
            window::failed(&app, label);
        }
    })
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
