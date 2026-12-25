//! Long-lived ownership of the Rust profile, separate from the host's
//! activation channel and the per-session lock shared with Electron.
//! Never lock profile.v1.json itself. A successful save replaces its inode.
use super::{Issue, Path};
use sha2::{Digest, Sha256, digest::Output};
use std::io::ErrorKind;

#[cfg(windows)]
use std::os::windows::io::{FromRawHandle, OwnedHandle};
#[cfg(target_os = "linux")]
use std::{
    fs::{self, File, TryLockError},
    os::{
        linux::net::SocketAddrExt,
        unix::{
            fs::{MetadataExt, OpenOptionsExt},
            net::{SocketAddr, UnixDatagram},
        },
    },
    sync::OnceLock,
};

pub(super) struct Lease {
    #[cfg(windows)]
    _name: OwnedHandle,
    #[cfg(target_os = "linux")]
    _name: UnixDatagram,
    #[cfg(target_os = "linux")]
    directory: OnceLock<File>,
    identity: Output<Sha256>,
}

// Resolve aliases even on first launch, without creating the profile or
// any parent. Refuse ambiguous components after a missing ancestor.
fn identity(path: &Path) -> Result<Output<Sha256>, Issue> {
    if !path.is_absolute() {
        return Err(Issue::Invalid);
    }
    let mut parent = path;
    let mut missing = Vec::new();
    let mut resolved = loop {
        match parent.canonicalize() {
            Ok(folder) => break folder,
            Err(e) if e.kind() == ErrorKind::NotFound => {
                missing.push(parent.file_name().ok_or(Issue::Storage)?);
                parent = parent.parent().ok_or(Issue::Storage)?;
            }
            Err(_) => return Err(Issue::Storage),
        }
    };
    resolved.extend(missing.into_iter().rev());
    #[cfg(windows)]
    let resolved = resolved.to_string_lossy().to_lowercase();
    Ok(Sha256::digest(
        Path::new(&resolved).as_os_str().as_encoded_bytes(),
    ))
}

impl Lease {
    pub(super) fn acquire(folder: &Path) -> Result<Self, Issue> {
        let identity = identity(folder)?;
        #[cfg(windows)]
        {
            use windows_sys::Win32::{
                Foundation::{ERROR_ALREADY_EXISTS, GetLastError},
                System::Threading::CreateMutexW,
            };
            // Global covers separate desktop sessions using one profile.
            // Only existence is significant. Do not take thread ownership.
            let name: Vec<u16> = format!(r"Global\NekoNextRustProfile-v1-{identity:x}")
                .encode_utf16()
                .chain([0])
                .collect();
            // SAFETY: the name is NUL-terminated. Null security attributes
            // use the caller's default DACL and a non-inheritable handle.
            let (raw, status) = unsafe {
                let handle = CreateMutexW(std::ptr::null(), 0, name.as_ptr());
                (handle, GetLastError())
            };
            if raw.is_null() {
                return Err(Issue::Unavailable);
            }
            // SAFETY: a successful CreateMutexW transfers one handle, also
            // when opening a pre-existing object. Close it on every path.
            let handle = unsafe { OwnedHandle::from_raw_handle(raw) };
            if status == ERROR_ALREADY_EXISTS {
                return Err(Issue::Busy);
            }
            Ok(Self {
                _name: handle,
                identity,
            })
        }
        #[cfg(target_os = "linux")]
        {
            // Protect even a missing directory, including two host variants
            // started with different spellings of the same isolated path.
            let key = format!("NekoNextRustProfile-v1-{identity:x}");
            let addr = SocketAddr::from_abstract_name(key).map_err(|_| Issue::Unavailable)?;
            let name = UnixDatagram::bind_addr(&addr).map_err(|e| match e.kind() {
                ErrorKind::AddrInUse => Issue::Busy,
                _ => Issue::Unavailable,
            })?;
            let directory = lock_directory(folder)?
                .map(OnceLock::from)
                .unwrap_or_default();
            Ok(Self {
                _name: name,
                directory,
                identity,
            })
        }
        #[cfg(not(any(windows, target_os = "linux")))]
        {
            let _ = identity;
            Err(Issue::Unavailable)
        }
    }

    /// A new directory might have appeared in a different network
    /// namespace since launch. Never read that profile without a lock.
    pub(super) fn covers(&self, primary: &Path) -> Result<bool, Issue> {
        let folder = primary.parent().ok_or(Issue::Storage)?;
        if identity(folder)? != self.identity {
            return Err(Issue::Storage);
        }
        #[cfg(target_os = "linux")]
        {
            let Some(file) = self.directory.get() else {
                return Ok(false);
            };
            let held = file.metadata().map_err(|_| Issue::Storage)?;
            let target = folder.metadata().map_err(|_| Issue::Storage)?;
            if (held.dev(), held.ino()) != (target.dev(), target.ino()) {
                return Err(Issue::Storage);
            }
        }
        Ok(true)
    }

    pub(super) fn before_write(&self, primary: &Path) -> Result<(), Issue> {
        if self.covers(primary)? {
            return Ok(());
        }
        #[cfg(target_os = "linux")]
        {
            let folder = primary.parent().ok_or(Issue::Storage)?;
            let file = lock_directory(folder)?.ok_or(Issue::Storage)?;
            // The original snapshot had no profile. Even an owner that
            // has already exited may have saved settings in the meantime.
            for path in [primary, &super::files::backup(primary)] {
                if !matches!(fs::symlink_metadata(path), Err(e) if e.kind() == ErrorKind::NotFound)
                {
                    return Err(Issue::Storage);
                }
            }
            self.directory.set(file).map_err(|_| Issue::Busy)?;
        }
        Ok(())
    }
}

#[cfg(target_os = "linux")]
fn lock_directory(path: &Path) -> Result<Option<File>, Issue> {
    // Directory locks also work across network namespaces and bind mounts.
    // No write permission, lock file, PID cleanup or directory scan required.
    let file = match File::options()
        .read(true)
        .custom_flags(libc::O_DIRECTORY)
        .open(path)
    {
        Ok(file) => file,
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err(Issue::Storage),
    };
    file.try_lock().map_err(|e| match e {
        TryLockError::WouldBlock => Issue::Busy,
        TryLockError::Error(_) => Issue::Storage,
    })?;
    Ok(Some(file))
}
