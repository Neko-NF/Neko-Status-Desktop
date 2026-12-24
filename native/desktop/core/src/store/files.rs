//! Bounded, read-only discovery. Writes stage a verified sibling so a full
//! disk, locked destination or interrupted save cannot truncate the original.
use crate::model::Issue;
use std::{
    fs::{self, OpenOptions},
    io::{self, Read, Seek, Write},
    path::{Path, PathBuf},
};
use uuid::Uuid;
use zeroize::Zeroizing;

#[cfg(unix)]
use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt};
#[cfg(windows)]
use {
    std::os::windows::fs::{MetadataExt, OpenOptionsExt},
    windows_sys::Win32::Storage::FileSystem::{
        FILE_ATTRIBUTE_REPARSE_POINT, FILE_FLAG_OPEN_REPARSE_POINT, FILE_SHARE_READ,
    },
};

pub(super) const MAX_PROFILE: usize = 128 * 1024;
pub(super) const MAX_LEGACY: usize = 4 * 1024 * 1024;

pub(super) fn backup(path: &Path) -> PathBuf {
    let mut name = path.as_os_str().to_owned();
    name.push(".bak");
    name.into()
}

pub(super) fn read(path: &Path, limit: usize) -> io::Result<Option<Zeroizing<Vec<u8>>>> {
    let meta = match fs::symlink_metadata(path) {
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
        result => result?,
    };
    let invalid = io::ErrorKind::InvalidData;
    if !meta.is_file() || meta.len() > limit as u64 {
        return Err(invalid.into());
    }
    let mut open = OpenOptions::new();
    open.read(true);
    #[cfg(unix)]
    open.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    #[cfg(windows)]
    open.custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
        .share_mode(FILE_SHARE_READ);
    let file = open.open(path)?;
    let actual = file.metadata()?;
    if !actual.is_file() || actual.len() != meta.len() {
        return Err(invalid.into());
    }
    #[cfg(windows)]
    if actual.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
        return Err(invalid.into());
    }
    let size = actual.len() as usize;
    let mut bytes = Zeroizing::new(Vec::with_capacity(size + 1));
    file.take((size + 1) as u64).read_to_end(&mut bytes)?;
    if bytes.len() != size {
        return Err(invalid.into());
    }
    Ok(Some(bytes))
}

pub(super) fn prepare_folder(file: &Path, legacy: &[PathBuf]) -> Result<(), Issue> {
    let folder = file.parent().ok_or(Issue::Storage)?;
    let mut dir = fs::DirBuilder::new();
    dir.recursive(true);
    #[cfg(unix)]
    dir.mode(0o700);
    dir.create(folder).map_err(|_| Issue::Storage)?;

    // Canonicalize parent aliases, including a symlink or a .. component.
    // The comparison is conservative on case-sensitive test systems too.
    fn identity(path: &Path) -> String {
        path.canonicalize()
            .or_else(|_| {
                let parent = path.parent().ok_or(io::ErrorKind::InvalidInput)?;
                let name = path.file_name().ok_or(io::ErrorKind::InvalidInput)?;
                parent.canonicalize().map(|p| p.join(name))
            })
            .unwrap_or_else(|_| path.to_owned())
            .to_string_lossy()
            .to_lowercase()
    }
    let targets = [identity(file), identity(&backup(file))];
    if legacy
        .iter()
        .any(|old| targets.contains(&identity(old)) || targets.contains(&identity(&backup(old))))
    {
        return Err(Issue::Storage);
    }
    Ok(())
}

pub(super) struct Staged {
    temp: PathBuf,
}

impl Staged {
    pub(super) fn new(file: &Path, body: &[u8]) -> Result<Self, Issue> {
        if body.len() > MAX_PROFILE {
            return Err(Issue::Storage);
        }
        let path = file.with_file_name(format!(".{}.tmp", Uuid::new_v4()));
        let mut opts = OpenOptions::new();
        opts.create_new(true).write(true).read(true);
        #[cfg(unix)]
        opts.mode(0o600);
        #[cfg(windows)]
        opts.share_mode(0);

        let mut handle = opts.open(&path).map_err(|_| Issue::Storage)?;
        let stage = Self { temp: path };
        // Use the same file handle for readback. Close it before cleanup,
        // including on Windows where the temporary file is not shared.
        let result = (|| -> io::Result<bool> {
            handle.write_all(body)?;
            handle.sync_all()?;
            handle.rewind()?;
            let mut check = Vec::with_capacity(body.len() + 1);
            Read::by_ref(&mut handle)
                .take(body.len() as u64 + 1)
                .read_to_end(&mut check)?;
            Ok(check == body)
        })();
        drop(handle);
        if !matches!(result, Ok(true)) {
            return Err(Issue::Storage);
        }
        Ok(stage)
    }

    pub(super) fn commit(mut self, file: &Path) -> Result<(), Issue> {
        replace(&self.temp, file).map_err(|_| Issue::Storage)?;
        self.temp.clear();
        Ok(())
    }
}

impl Drop for Staged {
    fn drop(&mut self) {
        if !self.temp.as_os_str().is_empty() {
            let _ = fs::remove_file(&self.temp);
        }
    }
}

#[cfg(not(windows))]
fn replace(source: &Path, target: &Path) -> io::Result<()> {
    fs::rename(source, target)?;
    // The rename already committed. Some filesystems do not support fsync
    // on a directory. A failure here must not imply the old file survived.
    if let Some(folder) = target.parent() {
        let _ = fs::File::open(folder).and_then(|f| f.sync_all());
    }
    Ok(())
}

#[cfg(windows)]
fn replace(source: &Path, target: &Path) -> io::Result<()> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Storage::FileSystem::{
        MOVEFILE_REPLACE_EXISTING, MOVEFILE_WRITE_THROUGH, MoveFileExW,
    };
    let wide = |p: &Path| -> io::Result<Vec<u16>> {
        let mut text: Vec<_> = p.as_os_str().encode_wide().collect();
        if text.contains(&0) {
            return Err(io::ErrorKind::InvalidInput.into());
        }
        text.push(0);
        Ok(text)
    };
    let from = wide(source)?;
    let to = wide(target)?;
    // SAFETY: both paths are NUL-terminated UTF-16 and live for this call.
    // The unique temporary file is in the target directory on the same volume.
    if unsafe {
        MoveFileExW(
            from.as_ptr(),
            to.as_ptr(),
            MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH,
        )
    } == 0
    {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}
