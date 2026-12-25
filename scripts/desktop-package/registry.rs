//! Fixed 64-bit HKCU records only. Never expand strings or delete subtrees.
use crate::{APP, Code, KEY, PRODUCT, Result, check, windows::wide};
use std::{
    ffi::c_void,
    path::Path,
    ptr::{null, null_mut},
};

type HKey = isize;
const USER: HKey = 0x80000001u32 as i32 as isize;
const VIEW: u32 = 0x0100;
const ACCESS: u32 = 0x20019 | 2 | VIEW; // KEY_READ | KEY_SET_VALUE | KEY_WOW64_64KEY
const REGISTER: &str = r"Software\Microsoft\Windows\CurrentVersion\Uninstall";
const STARTUP: &str = r"Software\Microsoft\Windows\CurrentVersion\Run";

#[link(name = "advapi32")]
unsafe extern "system" {
    fn RegOpenKeyExW(key: HKey, path: *const u16, opts: u32, access: u32, out: *mut HKey) -> i32;
    fn RegCreateKeyExW(
        key: HKey,
        path: *const u16,
        reserved: u32,
        class: *mut u16,
        opts: u32,
        access: u32,
        security: *mut c_void,
        out: *mut HKey,
        state: *mut u32,
    ) -> i32;
    fn RegCloseKey(key: HKey) -> i32;
    fn RegQueryValueExW(
        key: HKey,
        name: *const u16,
        reserved: *const u32,
        kind: *mut u32,
        data: *mut u8,
        size: *mut u32,
    ) -> i32;
    fn RegSetValueExW(
        key: HKey,
        name: *const u16,
        reserved: u32,
        kind: u32,
        data: *const u8,
        size: u32,
    ) -> i32;
    fn RegDeleteValueW(key: HKey, name: *const u16) -> i32;
    fn RegDeleteKeyExW(key: HKey, path: *const u16, view: u32, reserved: u32) -> i32;
    fn RegQueryInfoKeyW(
        key: HKey,
        class: *mut u16,
        class_len: *mut u32,
        reserved: *mut u32,
        children: *mut u32,
        max_child: *mut u32,
        max_class: *mut u32,
        count: *mut u32,
        max_name: *mut u32,
        max_value: *mut u32,
        security: *mut u32,
        time: *mut c_void,
    ) -> i32;
}

type Value = (u32, Vec<u8>);
fn string(value: &str) -> Value {
    (
        1,
        wide(value).into_iter().flat_map(u16::to_le_bytes).collect(),
    )
}

struct Key(HKey);
impl Drop for Key {
    fn drop(&mut self) {
        // SAFETY: only a successfully opened key is stored here.
        unsafe {
            RegCloseKey(self.0);
        }
    }
}

impl Key {
    fn open(path: &str, create: bool) -> Result<Option<Self>> {
        let mut raw = 0;
        let mut disposition = 0;
        let name = wide(path);
        // SAFETY: paths are fixed, terminated strings. The key and creation
        // disposition outputs are writable. No optional class or attributes.
        let status = unsafe {
            if create {
                RegCreateKeyExW(
                    USER,
                    name.as_ptr(),
                    0,
                    null_mut(),
                    0,
                    ACCESS,
                    null_mut(),
                    &mut raw,
                    &mut disposition,
                )
            } else {
                RegOpenKeyExW(USER, name.as_ptr(), 0, ACCESS, &mut raw)
            }
        };
        match status {
            0 => {
                let key = Self(raw);
                // A record that appeared after preflight is not ours.
                check(!create || disposition == 1, Code::Ownership)?;
                Ok(Some(key))
            }
            2 | 3 if !create => Ok(None),
            _ => Err(Code::Registry),
        }
    }

    fn value(&self, name: &str) -> Result<Option<Value>> {
        let mut bytes = vec![0u8; 4096];
        let mut size = bytes.len() as u32;
        let mut kind = 0;
        // SAFETY: the open key and value name live through this call. The
        // size parameter is in bytes, initialized to our output capacity.
        let status = unsafe {
            RegQueryValueExW(
                self.0,
                wide(name).as_ptr(),
                null(),
                &mut kind,
                bytes.as_mut_ptr(),
                &mut size,
            )
        };
        match status {
            0 => {
                bytes.truncate(size as usize);
                Ok(Some((kind, bytes)))
            }
            2 => Ok(None),
            234 => Ok(Some((0, Vec::new()))), // oversized is never ours
            _ => Err(Code::Registry),
        }
    }

    fn shape(&self) -> Result<(u32, usize)> {
        let mut children = 0;
        let mut count = 0;
        // SAFETY: only the two returned counters are requested.
        let status = unsafe {
            RegQueryInfoKeyW(
                self.0,
                null_mut(),
                null_mut(),
                null_mut(),
                &mut children,
                null_mut(),
                null_mut(),
                &mut count,
                null_mut(),
                null_mut(),
                null_mut(),
                null_mut(),
            )
        };
        check(status == 0, Code::Registry)?;
        Ok((children, count as usize))
    }
}

pub struct Record {
    path: String,
    fields: Vec<(&'static str, Value)>,
}

impl Record {
    pub fn new(folder: &Path, version: &str) -> Self {
        let file = folder.join("Uninstall.exe");
        let command = format!("\"{}\"", file.display());
        let flag = || (4, 1u32.to_le_bytes().to_vec());
        Self {
            path: format!(r"{REGISTER}\{KEY}"),
            fields: vec![
                ("DisplayName", string(PRODUCT)),
                ("DisplayVersion", string(version)),
                ("Publisher", string("NF Team")),
                ("InstallLocation", string(&folder.to_string_lossy())),
                ("DisplayIcon", string(&folder.join(APP).to_string_lossy())),
                ("UninstallString", string(&command)),
                ("QuietUninstallString", string(&format!("{command} /S"))),
                ("NoModify", flag()),
                ("NoRepair", flag()),
            ],
        }
    }

    pub fn present(&self) -> Result<bool> {
        Ok(Key::open(&self.path, false)?.is_some())
    }

    /// A freshly created record grows in a fixed order. Only the installer
    /// recovering its own marker may remove an exact prefix, including an
    /// empty leaf interrupted immediately after creation.
    pub fn owned(&self, partial: bool) -> Result<bool> {
        let Some(key) = Key::open(&self.path, false)? else {
            return Ok(false);
        };
        self.matches(&key, partial)
    }

    fn matches(&self, key: &Key, partial: bool) -> Result<bool> {
        let (children, count) = key.shape()?;
        if children != 0 || count > self.fields.len() || (!partial && count != self.fields.len()) {
            return Ok(false);
        }
        for (name, expected) in self.fields.iter().take(count) {
            if key.value(name)?.as_ref() != Some(expected) {
                return Ok(false);
            }
        }
        Ok(true)
    }

    pub fn write(&self, expected: Option<&Self>) -> Result<()> {
        let key = Key::open(&self.path, expected.is_none())?.ok_or(Code::Ownership)?;
        if let Some(previous) = expected {
            check(previous.matches(&key, false)?, Code::Ownership)?;
        }
        crate::checkpoint("record-open");
        for (name, (kind, bytes)) in &self.fields {
            // SAFETY: values use an explicit byte length and fixed types.
            let rc = unsafe {
                RegSetValueExW(
                    key.0,
                    wide(name).as_ptr(),
                    0,
                    *kind,
                    bytes.as_ptr(),
                    bytes.len() as u32,
                )
            };
            check(rc == 0, Code::Registry)?;
            crate::checkpoint(name);
        }
        check(self.owned(false)?, Code::Registry)
    }

    pub fn remove(&self, partial: bool) -> Result<()> {
        if self.owned(partial)? {
            // SAFETY: delete a single exact-match leaf, never a registry tree.
            let rc = unsafe { RegDeleteKeyExW(USER, wide(&self.path).as_ptr(), VIEW, 0) };
            check(rc == 0, Code::Registry)?;
        }
        Ok(())
    }
}

pub fn clear_startup(folder: &Path) -> Result<()> {
    let Some(run) = Key::open(STARTUP, false)? else {
        return Ok(());
    };
    let command = format!("\"{}\" --background", folder.join(APP).display());
    if run.value("NekoNextRust")? == Some(string(&command)) {
        // SAFETY: our path, exact arguments and REG_SZ type all matched.
        let rc = unsafe { RegDeleteValueW(run.0, wide("NekoNextRust").as_ptr()) };
        check(rc == 0, Code::Registry)?;
    }
    Ok(())
}
