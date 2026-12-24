//! Neko Next shares a session mutex across host implementations. Legacy
//! clients do not know this mutex, so check their fixed names separately.
use super::{Issue, Kernel, Previous, isolated};
use crate::model::StartupProblem;
use std::{
    mem::{size_of, size_of_val},
    os::windows::ffi::OsStrExt,
    path::Path,
    ptr::{null, null_mut},
};
use windows_sys::{
    Win32::{
        Foundation::{
            ERROR_ALREADY_EXISTS, ERROR_FILE_NOT_FOUND, ERROR_MORE_DATA, ERROR_NO_MORE_FILES,
            ERROR_PATH_NOT_FOUND, ERROR_SUCCESS, GetLastError, INVALID_HANDLE_VALUE,
        },
        System::{
            Diagnostics::ToolHelp::{
                CreateToolhelp32Snapshot, PROCESSENTRY32W, Process32FirstW, Process32NextW,
                TH32CS_SNAPPROCESS,
            },
            Registry::{
                HKEY, HKEY_CURRENT_USER, KEY_QUERY_VALUE, KEY_SET_VALUE, KEY_WOW64_64KEY,
                REG_CREATED_NEW_KEY, REG_LINK, REG_OPTION_OPEN_LINK, REG_SZ, RRF_NOEXPAND,
                RRF_RT_ANY, RegCloseKey, RegCreateKeyExW, RegDeleteValueW, RegGetValueW,
                RegOpenKeyExW, RegQueryValueExW, RegSetValueExW,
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

// The Run key is scoped to this user and the same 64-bit view as the
// uninstaller. Keep the inspected handle through the mutation. Opening each
// component as a link prevents a redirected ancestor from changing our target.
struct LoginKey(HKEY);

impl Drop for LoginKey {
    fn drop(&mut self) {
        // SAFETY: only owned handles returned by open/create enter LoginKey.
        unsafe { RegCloseKey(self.0) };
    }
}

impl LoginKey {
    fn open(edit: Option<bool>) -> Result<Option<Self>, StartupProblem> {
        const PATH: [PCWSTR; 5] = [
            w!("Software"),
            w!("Microsoft"),
            w!("Windows"),
            w!("CurrentVersion"),
            w!("Run"),
        ];
        let mut key: Option<Self> = None;
        for (depth, name) in PATH.iter().enumerate() {
            let parent = key.as_ref().map_or(HKEY_CURRENT_USER, |k| k.0);
            let mut handle = null_mut();
            let mut flags = KEY_QUERY_VALUE | KEY_WOW64_64KEY;
            if edit.is_some() && depth + 1 == PATH.len() {
                flags |= KEY_SET_VALUE;
            }
            // SAFETY: parent remains live, name is a static terminated component.
            let status =
                unsafe { RegOpenKeyExW(parent, *name, REG_OPTION_OPEN_LINK, flags, &mut handle) };
            let child = match exists(status) {
                Some(true) => Self(handle),
                Some(false) if edit == Some(true) => {
                    let mut disposition = 0;
                    // SAFETY: create only a missing component of our fixed path.
                    // An intervening open of an existing key does not permit edits.
                    let result = unsafe {
                        RegCreateKeyExW(
                            parent,
                            *name,
                            0,
                            null(),
                            0,
                            flags,
                            null(),
                            &mut handle,
                            &mut disposition,
                        )
                    };
                    if result != ERROR_SUCCESS {
                        return Err(StartupProblem::Unavailable);
                    }
                    let created = Self(handle);
                    if disposition != REG_CREATED_NEW_KEY {
                        return Err(StartupProblem::Unavailable);
                    }
                    created
                }
                Some(false) => return Ok(None),
                None => return Err(StartupProblem::Unavailable),
            };
            let mut kind = 0;
            // SAFETY: query only the type on the open key, never a link target.
            let link = unsafe {
                RegQueryValueExW(
                    child.0,
                    w!("SymbolicLinkValue"),
                    null(),
                    &mut kind,
                    null_mut(),
                    null_mut(),
                )
            };
            if exists(link).is_none() || kind == REG_LINK {
                return Err(StartupProblem::Unavailable);
            }
            key = Some(child);
        }
        Ok(key)
    }

    fn configured(&self, expected: &[u16]) -> Result<bool, StartupProblem> {
        let mut value = [0u16; COMMAND_LIMIT];
        let mut size = size_of_val(&value) as u32;
        let mut kind = 0;
        // SAFETY: use raw bytes. RegGetValueW can supply a missing terminator
        // and make a malformed value appear to be the command we wrote.
        let status = unsafe {
            RegQueryValueExW(
                self.0,
                OWN,
                null(),
                &mut kind,
                value.as_mut_ptr().cast(),
                &mut size,
            )
        };
        matches_command(status, kind, &value, size, expected)
    }
}

fn matches_command(
    status: u32,
    kind: u32,
    value: &[u16],
    size: u32,
    expected: &[u16],
) -> Result<bool, StartupProblem> {
    match status {
        ERROR_FILE_NOT_FOUND | ERROR_PATH_NOT_FOUND => Ok(false),
        ERROR_SUCCESS
            if kind == REG_SZ
                && size as usize == size_of_val(expected)
                && value.starts_with(expected) =>
        {
            Ok(true)
        }
        ERROR_SUCCESS | ERROR_MORE_DATA => Err(StartupProblem::Other),
        _ => Err(StartupProblem::Unavailable),
    }
}

fn configured(expected: &[u16]) -> Result<bool, StartupProblem> {
    match LoginKey::open(None)? {
        Some(key) => key.configured(expected),
        None => Ok(false),
    }
}

pub(crate) fn startup_status() -> Result<bool, StartupProblem> {
    if isolated() {
        return Ok(false);
    }
    configured(&expected().map_err(|_| StartupProblem::Unavailable)?)
}

pub fn set_startup(enabled: bool) -> Result<(), Issue> {
    let cmd = expected()?;
    if configured(&cmd).map_err(|_| Issue::Storage)? == enabled {
        return Ok(());
    }
    let Some(key) = LoginKey::open(Some(enabled)).map_err(|_| Issue::Storage)? else {
        return if enabled { Err(Issue::Storage) } else { Ok(()) };
    };
    change(
        enabled,
        || key.configured(&cmd),
        || {
            // SAFETY: only a fixed value and an absolute, terminated executable
            // command may be written on the same handle checked by change().
            unsafe {
                if enabled {
                    RegSetValueExW(
                        key.0,
                        OWN,
                        0,
                        REG_SZ,
                        cmd.as_ptr().cast(),
                        size_of_val(cmd.as_slice()) as u32,
                    )
                } else {
                    RegDeleteValueW(key.0, OWN)
                }
            }
        },
    )
}

fn change(
    enabled: bool,
    read: impl Fn() -> Result<bool, StartupProblem>,
    write: impl FnOnce() -> u32,
) -> Result<(), Issue> {
    if read().map_err(|_| Issue::Storage)? == enabled {
        return Ok(());
    }
    if write() != ERROR_SUCCESS || read() != Ok(enabled) {
        return Err(Issue::Storage);
    }
    Ok(())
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
        let read = |status, bytes| matches_command(status, REG_SZ, &cmd, bytes, &cmd);
        assert_eq!(read(ERROR_FILE_NOT_FOUND, size), Ok(false));
        assert_eq!(read(ERROR_SUCCESS, size), Ok(true));
        assert_eq!(read(ERROR_SUCCESS, size + 2), Err(StartupProblem::Other));
        assert_eq!(read(ERROR_SUCCESS, size - 2), Err(StartupProblem::Other));
        assert_eq!(read(ERROR_MORE_DATA, size), Err(StartupProblem::Other));
        assert_eq!(read(5, size), Err(StartupProblem::Unavailable));
        for ty in [2, 3, 4] {
            assert_eq!(
                matches_command(ERROR_SUCCESS, ty, &cmd, size, &cmd),
                Err(StartupProblem::Other)
            );
        }
        let other = command(Path::new(r"D:\Fixture\Neko.exe")).unwrap();
        assert_eq!(
            matches_command(ERROR_SUCCESS, REG_SZ, &other, size, &cmd),
            Err(StartupProblem::Other)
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
                change(
                    target,
                    || Err(StartupProblem::Other),
                    || panic!("unknown owner")
                ),
                Err(Issue::Storage)
            );
            assert_eq!(
                change(
                    !target,
                    || Err(StartupProblem::Unavailable),
                    || panic!("read failed")
                ),
                Err(Issue::Storage)
            );
        }
        let occupied = std::cell::Cell::new(false);
        assert_eq!(
            change(
                true,
                || if occupied.get() {
                    Err(StartupProblem::Other)
                } else {
                    Ok(false)
                },
                || {
                    occupied.set(true);
                    ERROR_SUCCESS
                }
            ),
            Err(Issue::Storage)
        );
    }
}
