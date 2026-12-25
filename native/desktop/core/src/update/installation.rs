//! The NSIS helper always targets one known-folder slot. A receipt proves
//! layout and consistency only. It never replaces the catalog or WinTrust.
use std::{
    fs::{self, File},
    io::Read,
    path::{Path, PathBuf},
    sync::{Arc, atomic::AtomicBool},
};

use super::{Cache, Issue, Product, cache, checkpoint, require};

const RECEIPT: &str = ".neko-package";
const FILE_LIMIT: u64 = 512 * 1024 * 1024;

#[cfg(test)]
mod tests;

// Same order as desktop-package/build.py::installer and helper.rs::names.
// Never accept filenames or destinations from the local marker.
fn payload(product: Product) -> Vec<String> {
    let mut files = vec![
        product.executable(),
        "LICENSE.txt".into(),
        "THIRD-PARTY-NOTICES.txt".into(),
        "README.txt".into(),
    ];
    if matches!(product, Product::Native) {
        files.push("FONT-LICENSE.txt".into());
    }
    files.extend(["Uninstall.exe".into(), ".menu.lnk".into()]);
    files
}

fn location(local: &Path, running: &Path, product: Product) -> Result<PathBuf, Issue> {
    let root = local.join("Programs").join(product.title());
    let expected = root.join(product.executable());
    // Test the spelling before opening anything, including another copy's
    // receipt. Aliases, renamed executables and ambiguous paths stay manual.
    require(local.is_absolute() && running.as_os_str() == expected.as_os_str())?;
    Ok(root)
}

fn members(root: &Path, files: &[String]) -> Result<(), Issue> {
    let mut count = 0;
    for entry in fs::read_dir(root).map_err(|_| Issue::Integrity)? {
        let name = entry.map_err(|_| Issue::Integrity)?.file_name();
        require(name == RECEIPT || files.iter().any(|f| name == f.as_str()))?;
        count += 1;
    }
    require(count == files.len() + 1)
}

fn open(path: &Path, limit: u64) -> Result<(File, u64), Issue> {
    let file = cache::lock(path)?;
    #[cfg(windows)]
    super::windows::direct(&file, path)?;
    let metadata = file.metadata().map_err(|_| Issue::Integrity)?;
    require(!metadata.permissions().readonly() && (1..=limit).contains(&metadata.len()))?;
    Ok((file, metadata.len()))
}

pub(super) struct Installation {
    pub(super) product: Product,
    pub(super) running: PathBuf,
    // Windows locks deny writes and renames through the final handoff. No
    // exclusive DELETE probe: the client executable is still mapped.
    files: Vec<File>,
    _directory: Arc<Cache>,
}

impl Installation {
    pub(super) fn inspect(
        local: &Path,
        running: &Path,
        product: Product,
        version: &str,
        stop: &AtomicBool,
    ) -> Result<Self, Issue> {
        checkpoint(stop)?;
        let root = location(local, running, product)?;
        let directory = Cache::open(&root, false)?;
        let names = payload(product);
        members(&root, &names)?;
        let (receipt, _) = open(&root.join(RECEIPT), 2048)?;
        let mut marker = String::new();
        (&receipt)
            .take(2049)
            .read_to_string(&mut marker)
            .map_err(|_| Issue::Integrity)?;
        // The writer emits a final LF. No local key, digest or version may
        // change the expected product or the current compile-time version.
        let mut lines = marker.split_terminator('\n');
        require(
            marker.len() <= 2048
                && marker.ends_with('\n')
                && lines.next() == Some("neko-package-v1")
                && lines.next() == Some(product.key().as_str())
                && lines.next() == Some(version),
        )?;
        let sums: Vec<_> = lines.collect();
        require(
            sums.len() == names.len()
                && sums.iter().all(|s| {
                    s.len() == 64 && s.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
                }),
        )?;
        let mut files = Vec::with_capacity(names.len() + 1);
        for (name, expected) in names.iter().zip(sums) {
            checkpoint(stop)?;
            let (mut file, size) = open(&root.join(name), FILE_LIMIT)?;
            cache::verify_bytes(&mut file, size, expected, stop)?;
            files.push(file);
        }
        files.push(receipt);
        Ok(Self {
            product,
            running: running.into(),
            files,
            _directory: directory,
        })
    }

    pub(super) fn host(&self) -> Result<File, Issue> {
        // A timed-out WinTrust provider may still be reading. Give each
        // invocation an independent file cursor bound to the same image.
        let (host, _) = open(&self.running, FILE_LIMIT)?;
        require(cache::identity(&host)? == cache::identity(&self.files[0])?)?;
        Ok(host)
    }

    // Re-resolve the known folder, ancestor guards, membership and file IDs.
    // The original read locks remain live, so no second hash pass is needed.
    pub(super) fn recheck(&self, local: &Path, running: &Path) -> Result<(), Issue> {
        let root = location(local, running, self.product)?;
        require(self.running.as_os_str() == running.as_os_str())?;
        let _guard = Cache::open(&root, false)?;
        let mut names = payload(self.product);
        members(&root, &names)?;
        names.push(RECEIPT.into());
        for (name, held) in names.iter().zip(&self.files) {
            let limit = if name == RECEIPT { 2048 } else { FILE_LIMIT };
            let (file, _) = open(&root.join(name), limit)?;
            require(cache::identity(held)? == cache::identity(&file)?)?;
        }
        Ok(())
    }
}
