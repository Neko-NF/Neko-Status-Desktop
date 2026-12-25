//! Minimal x64 Win32 boundary for the installer helper. No shell or elevation.
use crate::{Code, Result, check};
use std::{
    ffi::c_void,
    fs::{self, File, OpenOptions},
    io::{Read, Write},
    os::windows::{
        ffi::OsStrExt,
        fs::{MetadataExt, OpenOptionsExt},
        io::AsRawHandle,
    },
    path::{Component, Path, PathBuf, Prefix},
    ptr::{null, null_mut},
};

type Handle = *mut c_void;

#[repr(C)]
struct FileInfo {
    attributes: u32,
    times: [u32; 6],
    volume: u32,
    size: [u32; 2],
    links: u32,
    index: [u32; 2],
}

#[link(name = "kernel32")]
unsafe extern "system" {
    fn CreateMutexW(attributes: Handle, owner: i32, name: *const u16) -> Handle;
    fn GetLastError() -> u32;
    fn GetDriveTypeW(root: *const u16) -> u32;
    fn WaitForSingleObject(handle: Handle, milliseconds: u32) -> u32;
    fn ReleaseMutex(handle: Handle) -> i32;
    fn CloseHandle(handle: Handle) -> i32;
    fn GetFileInformationByHandle(file: Handle, info: *mut FileInfo) -> i32;
    fn GetFinalPathNameByHandleW(file: Handle, path: *mut u16, count: u32, flags: u32) -> u32;
    fn CompareStringOrdinal(a: *const u16, n: i32, b: *const u16, m: i32, ignore_case: i32) -> i32;
}

#[link(name = "shell32")]
unsafe extern "system" {
    fn SHGetFolderPathW(
        window: Handle,
        folder: i32,
        token: Handle,
        flags: u32,
        path: *mut u16,
    ) -> i32;
}

#[link(name = "bcrypt")]
unsafe extern "system" {
    fn BCryptOpenAlgorithmProvider(
        algorithm: *mut Handle,
        name: *const u16,
        provider: *const u16,
        flags: u32,
    ) -> i32;
    fn BCryptCloseAlgorithmProvider(algorithm: Handle, flags: u32) -> i32;
    fn BCryptCreateHash(
        algorithm: Handle,
        hash: *mut Handle,
        object: *mut u8,
        length: u32,
        secret: *const u8,
        secret_len: u32,
        flags: u32,
    ) -> i32;
    fn BCryptHashData(hash: Handle, data: *const u8, length: u32, flags: u32) -> i32;
    fn BCryptFinishHash(hash: Handle, digest: *mut u8, length: u32, flags: u32) -> i32;
    fn BCryptDestroyHash(hash: Handle) -> i32;
}

pub fn wide(text: &str) -> Vec<u16> {
    text.encode_utf16().chain([0]).collect()
}

pub struct Mutex(Handle);

impl Mutex {
    pub fn acquire(name: &str, wait: u32) -> Result<Self> {
        let name = wide(name);
        // SAFETY: a terminated fixed name, with default security and initial ownership.
        let (handle, status) = unsafe {
            let h = CreateMutexW(null_mut(), 1, name.as_ptr());
            (h, GetLastError())
        };
        check(!handle.is_null(), Code::Busy)?;
        if status == 183 {
            // SAFETY: existing mutex, owned by us only if the wait succeeds.
            if !matches!(unsafe { WaitForSingleObject(handle, wait) }, 0 | 128) {
                // SAFETY: the failed wait did not invalidate the open handle.
                unsafe { CloseHandle(handle) };
                return Err(Code::Busy);
            }
        }
        Ok(Self(handle))
    }
}

impl Drop for Mutex {
    fn drop(&mut self) {
        // SAFETY: this single-threaded helper owns both mutex and handle.
        unsafe {
            ReleaseMutex(self.0);
            CloseHandle(self.0);
        }
    }
}

pub fn shell_folder(id: i32) -> Result<PathBuf> {
    let mut value = [0u16; 260];
    // SAFETY: MAX_PATH output buffer. CSIDL_FLAG_DONT_VERIFY asks the shell
    // for the configured name only. Validate before opening any component.
    let status =
        unsafe { SHGetFolderPathW(null_mut(), id | 0x4000, null_mut(), 0, value.as_mut_ptr()) };
    check(status == 0, Code::Location)?;
    let end = value.iter().position(|v| *v == 0).ok_or(Code::Location)?;
    Ok(PathBuf::from(
        String::from_utf16(&value[..end]).map_err(|_| Code::Location)?,
    ))
}

const REPARSE: u32 = 0x400;
const OPEN_REPARSE: u32 = 0x00200000;
const BACKUP_SEMANTICS: u32 = 0x02000000;

pub fn directory(root: &Path) -> Result<()> {
    let meta = fs::symlink_metadata(root)?;
    check(
        meta.is_dir() && meta.file_attributes() & REPARSE == 0,
        Code::Ownership,
    )
}

fn direct(file: &File, path: &Path) -> Result<()> {
    let expected: Vec<_> = r"\\?\"
        .encode_utf16()
        .chain(path.as_os_str().encode_wide())
        .collect();
    check(expected.len() < 32768, Code::Location)?;
    let mut final_name = vec![0u16; expected.len() + 1];
    // SAFETY: 0 requests the normalized DOS name, including the verbatim
    // prefix. Larger paths are rejected without reading a truncated buffer.
    let actual = unsafe {
        GetFinalPathNameByHandleW(
            file.as_raw_handle(),
            final_name.as_mut_ptr(),
            final_name.len() as u32,
            0,
        )
    };
    check(actual as usize == expected.len(), Code::Ownership)?;
    // SAFETY: both UTF-16 buffers have exactly 'actual' initialized units to
    // compare. CompareStringOrdinal returns CSTR_EQUAL (2) on a match.
    let order = unsafe {
        CompareStringOrdinal(
            expected.as_ptr(),
            actual as i32,
            final_name.as_ptr(),
            actual as i32,
            1,
        )
    };
    check(order == 2, Code::Ownership)
}

pub fn guard(path: &Path, create: bool) -> Result<Vec<File>> {
    let Some(Component::Prefix(prefix)) = path.components().next() else {
        return Err(Code::Location);
    };
    let Prefix::Disk(letter) = prefix.kind() else {
        return Err(Code::Location);
    };
    check(
        path.is_absolute() && !path.components().any(|c| matches!(c, Component::ParentDir)),
        Code::Location,
    )?;
    let drive = [u16::from(letter), 58, 92, 0];
    // SAFETY: terminated drive root. Only DRIVE_FIXED is supported.
    let kind = unsafe { GetDriveTypeW(drive.as_ptr()) };
    check(kind == 3, Code::Location)?;
    let mut held = Vec::new();
    for ancestor in path.ancestors().collect::<Vec<_>>().into_iter().rev() {
        if ancestor.file_name().is_none() {
            continue;
        }
        if create
            && matches!(fs::symlink_metadata(ancestor), Err(ref e) if e.kind() == std::io::ErrorKind::NotFound)
        {
            fs::create_dir(ancestor)?;
        }
        directory(ancestor)?;
        // FILE_LIST_DIRECTORY is needed to participate in delete sharing.
        let file = OpenOptions::new()
            .access_mode(0x81)
            .share_mode(3)
            .custom_flags(OPEN_REPARSE | BACKUP_SEMANTICS)
            .open(ancestor)?;
        let meta = file.metadata()?;
        check(
            meta.is_dir() && meta.file_attributes() & REPARSE == 0,
            Code::Ownership,
        )?;
        direct(&file, ancestor)?;
        held.push(file);
    }
    Ok(held)
}

pub fn open(path: &Path, limit: u64) -> Result<File> {
    let handle = OpenOptions::new()
        .read(true)
        .share_mode(1)
        .custom_flags(OPEN_REPARSE)
        .open(path)?;
    let mut info = std::mem::MaybeUninit::<FileInfo>::uninit();
    // SAFETY: FileInfo has the layout of BY_HANDLE_FILE_INFORMATION.
    let ok = unsafe { GetFileInformationByHandle(handle.as_raw_handle(), info.as_mut_ptr()) };
    check(ok != 0, Code::Storage)?;
    // SAFETY: the API initialized the complete structure.
    let info = unsafe { info.assume_init() };
    let meta = handle.metadata()?;
    check(
        info.links == 1
            && info.attributes & REPARSE == 0
            && meta.is_file()
            && (1..=limit).contains(&meta.len()),
        Code::Ownership,
    )?;
    direct(&handle, path)?;
    Ok(handle)
}

pub fn unused(path: &Path) -> Result<()> {
    let metadata = fs::symlink_metadata(path)?;
    check(
        metadata.is_file() && metadata.file_attributes() & REPARSE == 0,
        Code::Ownership,
    )?;
    check(!metadata.permissions().readonly(), Code::Busy)?;
    // Include DELETE in addition to read/write. A read-only or locked license,
    // receipt or uninstaller must also block the swap before it starts.
    let exclusive = OpenOptions::new()
        .access_mode(0xc0010000)
        .share_mode(0)
        .custom_flags(OPEN_REPARSE)
        .open(path)
        .map_err(|_| Code::Busy)?;
    direct(&exclusive, path)
}

struct Hasher {
    algorithm: Handle,
    hash: Handle,
}
impl Drop for Hasher {
    fn drop(&mut self) {
        // SAFETY: BCrypt created any non-null handle. Close the hash first.
        unsafe {
            if !self.hash.is_null() {
                BCryptDestroyHash(self.hash);
            }
            if !self.algorithm.is_null() {
                BCryptCloseAlgorithmProvider(self.algorithm, 0);
            }
        }
    }
}

pub fn copy_hash(path: &Path, target: Option<&Path>) -> Result<String> {
    let input = open(path, 512 * 1024 * 1024)?;
    let Some(path) = target else {
        return hash(input, None);
    };
    let output = OpenOptions::new()
        .write(true)
        .create_new(true)
        .share_mode(0)
        .open(path)?;
    let result = hash(input, Some(output));
    if result.is_err() {
        // Only clean up a destination created by this invocation. This also
        // covers a short write or a failed flush inside hash().
        let _ = fs::remove_file(path);
    }
    result
}

fn hash(mut input: File, mut output: Option<File>) -> Result<String> {
    let mut state = Hasher {
        algorithm: null_mut(),
        hash: null_mut(),
    };
    let name = wide("SHA256");
    // SAFETY: handles are initialized by BCrypt. Null object storage requests
    // provider-managed memory on supported Windows versions.
    unsafe {
        check(
            BCryptOpenAlgorithmProvider(&mut state.algorithm, name.as_ptr(), null(), 0) == 0,
            Code::Storage,
        )?;
        check(
            BCryptCreateHash(
                state.algorithm,
                &mut state.hash,
                null_mut(),
                0,
                null(),
                0,
                0,
            ) == 0,
            Code::Storage,
        )?;
    }
    let mut buffer = vec![0u8; 64 * 1024];
    loop {
        let n = input.read(&mut buffer)?;
        if n == 0 {
            break;
        }
        // SAFETY: the buffer holds n initialized bytes for this synchronous call.
        let status = unsafe { BCryptHashData(state.hash, buffer.as_ptr(), n as u32, 0) };
        check(status == 0, Code::Storage)?;
        if let Some(file) = output.as_mut() {
            file.write_all(&buffer[..n])?;
        }
    }
    if let Some(file) = output {
        file.sync_all()?;
    }
    let mut sum = [0u8; 32];
    // SAFETY: SHA-256 writes exactly 32 bytes into the live output array.
    let status = unsafe { BCryptFinishHash(state.hash, sum.as_mut_ptr(), 32, 0) };
    check(status == 0, Code::Storage)?;
    Ok(sum.iter().map(|b| format!("{b:02x}")).collect())
}
