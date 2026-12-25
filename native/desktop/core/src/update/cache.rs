//! Cache paths are derived from validated versions. A receipt only describes
//! a transition; neither a path nor a trusted digest can come from local JSON.
use std::{
    fs::{self, File, OpenOptions},
    io::{BufWriter, Read, Seek, Write},
    path::{Component, Path, PathBuf},
    sync::Arc,
};

#[cfg(unix)]
use std::os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt};
#[cfg(windows)]
use {
    std::os::windows::{
        fs::{MetadataExt, OpenOptionsExt},
        io::AsRawHandle,
    },
    windows_sys::Win32::Storage::FileSystem::{
        BY_HANDLE_FILE_INFORMATION, FILE_ATTRIBUTE_REPARSE_POINT, FILE_FLAG_BACKUP_SEMANTICS,
        FILE_FLAG_OPEN_REPARSE_POINT, FILE_LIST_DIRECTORY, FILE_READ_ATTRIBUTES, FILE_SHARE_READ,
        FILE_SHARE_WRITE, GetFileInformationByHandle,
    },
};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use uuid::Uuid;

use super::{Issue, Product, catalog::Artifact, require};

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Transition {
    pub from: String,
    pub to: String,
    pub digest: String,
}

impl Transition {
    pub(super) fn new(from: &str, asset: &Artifact) -> Self {
        Self {
            from: from.into(),
            to: asset.version.clone(),
            digest: asset.digest.clone(),
        }
    }

    pub(super) fn filename(&self) -> String {
        format!("installed-{}.json", self.to)
    }
}

pub(super) struct Cache {
    path: PathBuf,
    // Keep each ancestor fixed while a filename will be used by CreateProcess.
    #[cfg(windows)]
    _directories: Vec<File>,
}

impl Cache {
    pub(super) fn open(path: &Path, create: bool) -> Result<Arc<Self>, Issue> {
        require(
            path.is_absolute() && !path.components().any(|c| matches!(c, Component::ParentDir)),
        )?;
        #[cfg(windows)]
        let mut directories = {
            use std::path::Prefix;
            require(
                matches!(path.components().next(), Some(Component::Prefix(p))
                if matches!(p.kind(), Prefix::Disk(_) | Prefix::VerbatimDisk(_))),
            )?;
            Vec::new()
        };
        for ancestor in path.ancestors().collect::<Vec<_>>().into_iter().rev() {
            if ancestor.file_name().is_none() {
                continue;
            }
            let meta = match fs::symlink_metadata(ancestor) {
                Err(error) if create && error.kind() == std::io::ErrorKind::NotFound => {
                    #[cfg(unix)]
                    fs::DirBuilder::new()
                        .mode(0o700)
                        .create(ancestor)
                        .map_err(|_| Issue::Storage)?;
                    #[cfg(not(unix))]
                    fs::create_dir(ancestor).map_err(|_| Issue::Storage)?;
                    fs::symlink_metadata(ancestor)
                }
                result => result,
            }
            .map_err(|_| Issue::Storage)?;
            require(meta.is_dir())?;
            #[cfg(windows)]
            {
                // Attribute-only handles do not participate in delete sharing.
                let directory = OpenOptions::new()
                    .access_mode(FILE_LIST_DIRECTORY | FILE_READ_ATTRIBUTES)
                    .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE)
                    .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_BACKUP_SEMANTICS)
                    .open(ancestor)
                    .map_err(|_| Issue::Integrity)?;
                let metadata = directory.metadata().map_err(|_| Issue::Integrity)?;
                require(
                    metadata.is_dir()
                        && metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT == 0,
                )?;
                directories.push(directory);
            }
        }
        Ok(Arc::new(Self {
            path: path.to_owned(),
            #[cfg(windows)]
            _directories: directories,
        }))
    }

    pub(super) fn confirm(&self, expected: &Transition) -> Result<(), Issue> {
        let file = lock(&self.path.join(expected.filename()))?;
        let mut bytes = Vec::new();
        file.take(1024)
            .read_to_end(&mut bytes)
            .map_err(|_| Issue::Storage)?;
        require(bytes.len() < 1024 && bytes.first() == Some(&b'{'))?;
        let found = serde_json::from_slice::<Transition>(&bytes).map_err(|_| Issue::Integrity)?;
        require(found == *expected)
    }
}

pub(super) fn lock(path: &Path) -> Result<File, Issue> {
    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    #[cfg(windows)]
    options
        .share_mode(FILE_SHARE_READ)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT);
    let file = options.open(path).map_err(|_| Issue::Integrity)?;
    identity(&file)?;
    Ok(file)
}

pub(super) fn identity(file: &File) -> Result<(u64, u64), Issue> {
    let metadata = file.metadata().map_err(|_| Issue::Integrity)?;
    require(metadata.is_file())?;
    #[cfg(unix)]
    {
        require(metadata.nlink() == 1)?;
        Ok((metadata.dev(), metadata.ino()))
    }
    #[cfg(windows)]
    {
        require(metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT == 0)?;
        let mut info = std::mem::MaybeUninit::<BY_HANDLE_FILE_INFORMATION>::uninit();
        // SAFETY: file remains open, info is valid for one complete output.
        let ok = unsafe { GetFileInformationByHandle(file.as_raw_handle(), info.as_mut_ptr()) };
        require(ok != 0)?;
        // SAFETY: the API succeeded and initialized the information structure.
        let info = unsafe { info.assume_init() };
        require(info.nNumberOfLinks == 1)?;
        Ok((
            u64::from(info.dwVolumeSerialNumber),
            (u64::from(info.nFileIndexHigh) << 32) | u64::from(info.nFileIndexLow),
        ))
    }
}

/// A canceled operation owns the only reference to its temporary path.
/// The writer is closed before deletion, including on Windows.
pub(super) struct Staged {
    path: PathBuf,
    cache: Arc<Cache>,
    writer: Option<BufWriter<File>>,
}

impl Staged {
    pub(super) fn new(cache: Arc<Cache>, installer: bool) -> Result<Self, Issue> {
        let extension = if installer { "exe" } else { "json" };
        let path = cache
            .path
            .join(format!(".partial-{}.{extension}", Uuid::new_v4()));
        let mut opts = OpenOptions::new();
        opts.create_new(true).write(true);
        #[cfg(unix)]
        opts.mode(0o600);
        #[cfg(windows)]
        opts.share_mode(0);
        let file = opts.open(&path).map_err(|_| Issue::Storage)?;
        Ok(Self {
            path,
            cache,
            writer: Some(BufWriter::with_capacity(64 * 1024, file)),
        })
    }

    pub(super) fn writer(&mut self) -> Result<&mut BufWriter<File>, Issue> {
        self.writer.as_mut().ok_or(Issue::Storage)
    }

    pub(super) fn seal(&mut self) -> Result<(), Issue> {
        let mut writer = self.writer.take().ok_or(Issue::Storage)?;
        writer
            .flush()
            .and_then(|_| writer.get_ref().sync_all())
            .map_err(|_| Issue::Storage)
    }

    pub(super) fn receipt(cache: Arc<Cache>, marker: &Transition) -> Result<Self, Issue> {
        let mut staged = Self::new(cache, false)?;
        serde_json::to_writer(staged.writer()?, marker).map_err(|_| Issue::Storage)?;
        staged.seal()?;
        Ok(staged)
    }

    pub(super) fn publish(mut self, name: &str) -> Result<(), Issue> {
        require(self.writer.is_none())?;
        let final_path = self.cache.path.join(name);
        if fs::symlink_metadata(&final_path).is_ok() {
            drop(lock(&final_path)?);
        }
        fs::rename(&self.path, final_path).map_err(|_| Issue::Storage)?;
        self.path.clear();
        Ok(())
    }
}

impl Drop for Staged {
    fn drop(&mut self) {
        drop(self.writer.take());
        if !self.path.as_os_str().is_empty() {
            let _ = fs::remove_file(&self.path);
        }
    }
}

pub(super) fn verify_bytes(
    file: &mut File,
    size: u64,
    expected: &str,
    stop: &std::sync::atomic::AtomicBool,
) -> Result<(), Issue> {
    require(file.metadata().map_err(|_| Issue::Integrity)?.len() == size)?;
    let mut digest = Sha256::new();
    let mut bytes = vec![0; 64 * 1024];
    let mut len = 0u64;
    loop {
        super::checkpoint(stop)?;
        let n = file.read(&mut bytes).map_err(|_| Issue::Storage)?;
        if n == 0 {
            break;
        }
        len += n as u64;
        require(len <= size)?;
        digest.update(&bytes[..n]);
    }
    require(len == size && format!("{:x}", digest.finalize()) == expected)?;
    file.rewind().map_err(|_| Issue::Storage)?;
    Ok(())
}

pub(super) struct Locked {
    // Drop order matters. Close the read handle before removing a staged file.
    pub file: File,
    pub path: PathBuf,
    staged: Option<Staged>,
    _cache: Arc<Cache>,
}

impl Locked {
    pub(super) async fn inspect(
        cache: Arc<Cache>,
        product: Product,
        asset: &Artifact,
        staged: Option<Staged>,
    ) -> Result<Self, Issue> {
        let asset = asset.clone();
        super::worker(move |stop| {
            let path = staged.as_ref().map_or_else(
                || cache.path.join(product.filename(&asset.version)),
                |draft| draft.path.clone(),
            );
            let mut file = lock(&path)?;
            verify_bytes(&mut file, asset.size, &asset.digest, stop)?;
            Ok(Self {
                file,
                path,
                staged,
                _cache: cache,
            })
        })
        .await
    }

    pub(super) fn publish(self, name: &str) -> Result<(), Issue> {
        let pending = self.staged.ok_or(Issue::Integrity)?;
        require(pending.path == self.path)?;
        drop(self.file);
        pending.publish(name)
    }
}
