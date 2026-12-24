//! Only wine.py builds this test. The child, display, Wine prefix and
//! network namespace are private to this run. No message is broadcast.
use std::{
    env,
    process::{Child, Command},
    thread::sleep,
    time::{Duration, Instant},
};
use windows_sys::{
    Win32::{
        Foundation::HWND,
        System::LibraryLoader::{GetModuleHandleW, GetProcAddress},
        UI::WindowsAndMessaging::{
            FindWindowW, GetWindowThreadProcessId, IsWindowVisible, PBT_APMRESUMEAUTOMATIC,
            PBT_APMRESUMESUSPEND, PBT_APMSUSPEND, SMTO_ABORTIFHUNG, SendMessageTimeoutW,
            WM_ENDSESSION, WM_POWERBROADCAST, WM_WTSSESSION_CHANGE, WTS_REMOTE_CONNECT,
            WTS_REMOTE_DISCONNECT, WTS_SESSION_LOCK, WTS_SESSION_UNLOCK,
        },
    },
    core::{s, w},
};

fn private_wine() {
    // SAFETY: only check for a Wine export in the process's live ntdll.
    // All names are static and terminated. No address is invoked.
    unsafe {
        let module = GetModuleHandleW(w!("ntdll.dll"));
        assert!(!module.is_null());
        assert!(GetProcAddress(module, s!("wine_get_version")).is_some());
    }
    let token = env::var("NEKO_TEST_WINE").unwrap();
    assert!(token.starts_with("neko-wine-"));
    let here = env::current_dir().unwrap();
    assert_eq!(here.file_name().unwrap(), token.as_str());
    assert!(here.join("hive/user.reg").is_file());
    assert_eq!(
        std::fs::read_to_string(r"C:\neko-host-smoke").unwrap(),
        token
    );
    assert!(!std::path::Path::new(r"C:\neko-profile").exists());
}

struct Program(Child);

impl Drop for Program {
    fn drop(&mut self) {
        // Only the disposable child can reach this path on a test failure.
        if matches!(self.0.try_wait(), Ok(None)) {
            let _ = self.0.kill();
            let _ = self.0.wait();
        }
    }
}

impl Program {
    fn launch(background: bool) -> Self {
        let mut command = Command::new(env::current_dir().unwrap().join("NekoNextTauri.exe"));
        if background {
            command.arg("--background");
        }
        Self(
            command
                .env("NEKO_NEXT_HOME", r"C:\neko-profile")
                .spawn()
                .unwrap(),
        )
    }

    fn wait(&mut self) {
        let started = Instant::now();
        loop {
            if let Some(code) = self.0.try_wait().unwrap() {
                assert!(code.success());
                return;
            }
            assert!(
                started.elapsed() < Duration::from_secs(8),
                "shutdown stalled"
            );
            sleep(Duration::from_millis(50));
        }
    }

    fn observer(&mut self) -> HWND {
        let started = Instant::now();
        let class = w!("NekoNextTauri.SystemEvents");
        loop {
            assert!(
                started.elapsed() < Duration::from_secs(15),
                "observer not registered"
            );
            assert!(self.0.try_wait().unwrap().is_none(), "early exit");
            // SAFETY: both arguments are static, nul-terminated class and title.
            let hwnd = unsafe { FindWindowW(class, class) };
            if !hwnd.is_null() {
                return hwnd;
            }
            sleep(Duration::from_millis(50));
        }
    }

    fn send(&mut self, hwnd: HWND, message: u32, arg: u32) {
        assert!(self.0.try_wait().unwrap().is_none());
        let mut pid = 0;
        // SAFETY: the writable pid identifies our live test child. The
        // messages below carry only integers and target its hidden HWND.
        unsafe {
            assert_ne!(GetWindowThreadProcessId(hwnd, &mut pid), 0);
            assert_eq!(self.0.id(), pid);
            assert_eq!(IsWindowVisible(hwnd), 0);
            assert_ne!(
                SendMessageTimeoutW(
                    hwnd,
                    message,
                    arg as usize,
                    0,
                    SMTO_ABORTIFHUNG,
                    2500,
                    std::ptr::null_mut(),
                ),
                0
            );
        }
        sleep(Duration::from_millis(60));
    }
}

fn main() {
    private_wine();
    let mut child = Program::launch(true);
    let hwnd = child.observer();
    println!("background");
    for arg in [
        WTS_SESSION_LOCK,
        WTS_REMOTE_DISCONNECT,
        WTS_REMOTE_CONNECT,
        WTS_SESSION_UNLOCK,
    ] {
        child.send(hwnd, WM_WTSSESSION_CHANGE, arg);
    }
    println!("session");
    for arg in [PBT_APMSUSPEND, PBT_APMRESUMEAUTOMATIC, PBT_APMRESUMESUSPEND] {
        child.send(hwnd, WM_POWERBROADCAST, arg);
    }
    println!("power");
    assert!(!std::path::Path::new(r"C:\neko-profile\webview").exists());
    // A fresh prefix has no WebView2 runtime. A reactivation must not
    // crash the existing service, start a second one, or block shutdown.
    Program::launch(false).wait();
    sleep(Duration::from_millis(500));
    child.send(hwnd, WM_ENDSESSION, 0);
    println!("single-instance");
    child.send(hwnd, WM_ENDSESSION, 1);
    child.wait();
    println!("stopped");
}
