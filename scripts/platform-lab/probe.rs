//! Built only by check.py against the public core API. Never ship this probe.
//! Its registry writes are restricted to a disposable Wine environment.
use neko_core::{
    model::{Issue, Previous},
    platform::{claim, previous, set_startup, startup},
};
use std::{
    env,
    ffi::c_void,
    io::{BufRead, BufReader, Write},
    process::{Command, Stdio},
};

#[link(name = "kernel32")]
unsafe extern "system" {
    fn GetModuleHandleW(name: *const u16) -> *mut c_void;
    fn GetProcAddress(module: *mut c_void, symbol: *const u8) -> *mut c_void;
}

fn require_private_wine() {
    let name: Vec<_> = "ntdll.dll\0".encode_utf16().collect();
    // SAFETY: the module name and symbol are terminated, and GetProcAddress
    // only checks for the Wine export. No pointer is invoked or freed.
    unsafe {
        let module = GetModuleHandleW(name.as_ptr());
        assert!(!module.is_null());
        assert!(!GetProcAddress(module, c"wine_get_version".as_ptr().cast()).is_null());
    }
    let lab = env::var("NEKO_PRIVATE_WINE_LAB").expect("Run check.py in Linux");
    assert!(lab.starts_with("neko-wine-"));
    let dir = env::current_dir().unwrap();
    assert_eq!(dir.file_name().unwrap(), lab.as_str());
    assert!(dir.join("hive/user.reg").is_file());
    // Check the *active* mapping before touching the registry. The launcher
    // placed this unpredictable marker inside the new prefix's own drive C.
    let marker = std::fs::read_to_string(r"C:\neko-private-platform-test").unwrap();
    assert_eq!(marker, lab);
    assert!(env::var_os("NEKO_NEXT_HOME").is_none());
}

fn check_other_installation() {
    assert!(!startup());
    assert_eq!(set_startup(false), Err(Issue::Storage));
    assert_eq!(set_startup(true), Err(Issue::Storage));
    assert!(matches!(claim(), Err(Issue::Busy)));
    println!("collision-safe");
    std::io::stdout().flush().unwrap();
    std::io::stdin().read_line(&mut String::new()).unwrap();
}

fn check_process() {
    let fixture = env::current_dir().unwrap().join("legacy/NekoStatusDev.exe");
    let mut child = Command::new(fixture)
        .arg("--hold")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let mut line = String::new();
    BufReader::new(child.stdout.take().unwrap())
        .read_line(&mut line)
        .unwrap();
    assert_eq!(line.trim(), "collision-safe");
    assert!(startup());
    assert_eq!(previous(), Previous::Running);
    child.stdin.take().unwrap().write_all(b"\n").unwrap();
    assert!(child.wait().unwrap().success());
    assert_eq!(previous(), Previous::Clear);
}

fn check_legacy_value() {
    // A one-byte REG_BINARY marker cannot launch anything.
    let edit = |verb, extra: &[&str]| {
        let result = Command::new(r"C:\windows\system32\reg.exe")
            .args([
                verb,
                r"HKCU\Software\Microsoft\Windows\CurrentVersion\Run",
                "/v",
                "NekoStatusPresenceAgentDev",
                "/f",
            ])
            .args(extra)
            .output()
            .unwrap();
        assert!(result.status.success());
    };
    assert_eq!(previous(), Previous::Clear);
    edit("add", &["/t", "REG_BINARY", "/d", "00"]);
    assert_eq!(previous(), Previous::Configured);
    edit("delete", &[]);
    assert_eq!(previous(), Previous::Clear);
}

fn main() {
    require_private_wine();
    if env::args().nth(1).as_deref() == Some("--hold") {
        return check_other_installation();
    }
    assert_eq!(previous(), Previous::Clear);
    assert!(!startup());
    let lease = claim().unwrap();
    set_startup(true).unwrap();
    set_startup(true).unwrap();
    assert!(startup());
    println!("startup-registered");
    check_process();
    println!("other-process-blocked");
    check_legacy_value();
    println!("legacy-login-detected");
    set_startup(false).unwrap();
    set_startup(false).unwrap();
    assert!(!startup());
    drop(lease);
    assert!(claim().is_ok());
    println!("startup-removed-and-mutex-reclaimed");
}
