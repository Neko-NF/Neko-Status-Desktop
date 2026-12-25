//! Validate the actual file handles with Windows policy. Only the owner's
//! synchronous handoff can start the installer, never a verification worker.
use std::{
    ffi::c_void,
    fs::File,
    mem::{size_of, size_of_val},
    os::windows::{ffi::OsStrExt, io::AsRawHandle},
    path::{Component, Path, PathBuf, Prefix},
    process::{Command, Stdio},
    ptr::null_mut,
    slice,
    sync::Arc,
};

use windows_sys::Win32::{
    Foundation::INVALID_HANDLE_VALUE,
    Security::WinTrust::{
        WINTRUST_ACTION_GENERIC_VERIFY_V2, WINTRUST_DATA, WINTRUST_DATA_0, WINTRUST_FILE_INFO,
        WTD_CHOICE_FILE, WTD_DISABLE_MD2_MD4, WTD_REVOCATION_CHECK_CHAIN_EXCLUDE_ROOT,
        WTD_REVOKE_WHOLECHAIN, WTD_STATEACTION_CLOSE, WTD_STATEACTION_VERIFY, WTD_UI_NONE,
        WTD_UICONTEXT_EXECUTE, WTHelperGetProvCertFromChain, WTHelperGetProvSignerFromChain,
        WTHelperProvDataFromStateData, WinVerifyTrust,
    },
    Storage::FileSystem::{
        FILE_VER_GET_NEUTRAL, GetDriveTypeW, GetFileVersionInfoExW, GetFileVersionInfoSizeExW,
        GetFinalPathNameByHandleW, VerQueryValueW,
    },
    UI::Shell::SHGetFolderPathW,
};

use super::{
    Issue, Live, Locked, Platform, Product, SignedFile, VERSION, installation::Installation,
    require, same_product,
};

// Match the transaction helper's SHGetFolderPathW flags, not LOCALAPPDATA.
// Never create the folder or resolve an untrusted installation destination.
fn source() -> Result<(PathBuf, PathBuf), Issue> {
    let mut local = [0u16; 260];
    // SAFETY: MAX_PATH buffer; no owner, token, or creation flag supplied.
    let status =
        unsafe { SHGetFolderPathW(null_mut(), 0x1c | 0x4000, null_mut(), 0, local.as_mut_ptr()) };
    require(status == 0)?;
    let end = local.iter().position(|c| *c == 0).ok_or(Issue::Integrity)?;
    let local = PathBuf::from(String::from_utf16(&local[..end]).map_err(|_| Issue::Integrity)?);
    let Some(Component::Prefix(prefix)) = local.components().next() else {
        return Err(Issue::Integrity);
    };
    let Prefix::Disk(drive) = prefix.kind() else {
        return Err(Issue::Integrity);
    };
    let root = [u16::from(drive), 58, 92, 0];
    // SAFETY: NUL-terminated DOS drive root. Only DRIVE_FIXED is supported.
    require(unsafe { GetDriveTypeW(root.as_ptr()) } == 3)?;
    let running = std::env::current_exe().map_err(|_| Issue::Unavailable)?;
    Ok((local, running))
}

pub(super) fn direct(file: &File, path: &Path) -> Result<(), Issue> {
    let expected: Vec<_> = r"\\?\"
        .encode_utf16()
        .chain(path.as_os_str().encode_wide())
        .collect();
    require(expected.len() < 32768)?;
    let mut actual = vec![0u16; expected.len() + 1];
    // SAFETY: file remains live; buffer capacity is in UTF-16 units. Reject
    // errors and truncation before comparing the normalized DOS name.
    let count = unsafe {
        GetFinalPathNameByHandleW(
            file.as_raw_handle(),
            actual.as_mut_ptr(),
            actual.len() as u32,
            0,
        )
    } as usize;
    require(count == expected.len() && actual[..count] == expected)
}

struct Trust(WINTRUST_DATA);

impl Drop for Trust {
    fn drop(&mut self) {
        if !self.0.hWVTStateData.is_null() {
            self.0.dwStateAction = WTD_STATEACTION_CLOSE;
            let mut action = WINTRUST_ACTION_GENERIC_VERIFY_V2;
            // SAFETY: the original WINTRUST_FILE_INFO, UTF-16 path and file
            // handle are alive until this guard closes the provider state.
            unsafe {
                WinVerifyTrust(INVALID_HANDLE_VALUE, &mut action, (&raw mut self.0).cast());
            }
        }
    }
}

fn certificate(path: &[u16], file: &File) -> Result<Vec<u8>, Issue> {
    let mut subject = WINTRUST_FILE_INFO {
        cbStruct: size_of::<WINTRUST_FILE_INFO>() as u32,
        pcwszFilePath: path.as_ptr(),
        hFile: file.as_raw_handle(),
        pgKnownSubject: null_mut(),
    };
    let mut state = Trust(WINTRUST_DATA {
        cbStruct: size_of::<WINTRUST_DATA>() as u32,
        pPolicyCallbackData: null_mut(),
        pSIPClientData: null_mut(),
        dwUIChoice: WTD_UI_NONE,
        fdwRevocationChecks: WTD_REVOKE_WHOLECHAIN,
        dwUnionChoice: WTD_CHOICE_FILE,
        Anonymous: WINTRUST_DATA_0 {
            pFile: &mut subject,
        },
        dwStateAction: WTD_STATEACTION_VERIFY,
        hWVTStateData: null_mut(),
        pwszURLReference: null_mut(),
        dwProvFlags: WTD_DISABLE_MD2_MD4 | WTD_REVOCATION_CHECK_CHAIN_EXCLUDE_ROOT,
        dwUIContext: WTD_UICONTEXT_EXECUTE,
        pSignatureSettings: null_mut(),
    });
    let mut action = WINTRUST_ACTION_GENERIC_VERIFY_V2;
    // SAFETY: the active union member points to subject, its path is
    // NUL-terminated and its shared-read handle cannot be written or deleted.
    let status =
        unsafe { WinVerifyTrust(INVALID_HANDLE_VALUE, &mut action, (&raw mut state.0).cast()) };
    require(status == 0 && !state.0.hWVTStateData.is_null())?;
    // SAFETY: the successful policy check owns all returned pointers until
    // Trust::drop. Check each pointer before use and copy the leaf DER now.
    unsafe {
        let data = WTHelperProvDataFromStateData(state.0.hWVTStateData);
        require(!data.is_null())?;
        let signer = WTHelperGetProvSignerFromChain(data, 0, 0, 0);
        require(!signer.is_null())?;
        let leaf = WTHelperGetProvCertFromChain(signer, 0)
            .as_ref()
            .ok_or(Issue::Integrity)?;
        let cert = leaf.pCert.as_ref().ok_or(Issue::Integrity)?;
        require(!cert.pbCertEncoded.is_null() && (1..=1024 * 1024).contains(&cert.cbCertEncoded))?;
        Ok(slice::from_raw_parts(cert.pbCertEncoded, cert.cbCertEncoded as usize).to_vec())
    }
}

// VerQueryValueW returns a pointer inside the version block. For string
// queries length is in UTF-16 units, for translation tables it is in bytes.
fn query<'a>(block: &'a [u32], key: &str, unit: usize) -> Result<&'a [u8], Issue> {
    let key: Vec<_> = key.encode_utf16().chain([0]).collect();
    let mut output: *mut c_void = null_mut();
    let mut length = 0;
    // SAFETY: only a GetFileVersionInfoExW result is supplied here. Both
    // output pointers are writable for this call and the key is terminated.
    let ok = unsafe {
        VerQueryValueW(
            block.as_ptr().cast(),
            key.as_ptr(),
            &mut output,
            &mut length,
        )
    };
    require(ok != 0 && length > 0 && !output.is_null())?;
    let start = (output as usize)
        .checked_sub(block.as_ptr() as usize)
        .ok_or(Issue::Integrity)?;
    let bytes = (length as usize)
        .checked_mul(unit)
        .ok_or(Issue::Integrity)?;
    require(start <= size_of_val(block) && bytes <= size_of_val(block) - start)?;
    // SAFETY: the checked range fits the initialized u32 buffer. A byte slice
    // has no alignment restriction and cannot outlive block.
    Ok(unsafe { slice::from_raw_parts(block.as_ptr().cast::<u8>().add(start), bytes) })
}

fn label(block: &[u32], key: &str) -> Result<String, Issue> {
    let value = query(block, key, 2)?;
    require(value.len() <= 1024)?;
    let words: Vec<_> = value
        .as_chunks::<2>()
        .0
        .iter()
        .copied()
        .map(u16::from_le_bytes)
        .collect();
    let text = String::from_utf16(&words).map_err(|_| Issue::Integrity)?;
    let label = text.trim_end_matches('\0');
    require(!label.is_empty() && !label.contains('\0'))?;
    Ok(label.into())
}

fn metadata(path: &[u16]) -> Result<(String, String), Issue> {
    // Use neutral version data from the signed file, never a localized
    // resource from an adjacent, unverified .mui file.
    // SAFETY: the path is NUL-terminated and the reserved handle is optional.
    let len = unsafe { GetFileVersionInfoSizeExW(FILE_VER_GET_NEUTRAL, path.as_ptr(), null_mut()) };
    require((1..=1024 * 1024).contains(&len))?;
    let mut block = vec![0u32; (len as usize).div_ceil(4)];
    // SAFETY: the u32 storage is aligned and contains at least len bytes.
    let ok = unsafe {
        GetFileVersionInfoExW(
            FILE_VER_GET_NEUTRAL,
            path.as_ptr(),
            0,
            len,
            block.as_mut_ptr().cast(),
        )
    };
    require(ok != 0)?;
    let languages = query(&block, r"\VarFileInfo\Translation", 1)?;
    let (entries, remainder) = languages.as_chunks::<4>();
    require(remainder.is_empty() && (1..=64).contains(&entries.len()))?;
    let mut identity = None;
    for &[a, b, c, d] in entries {
        let prefix = format!(
            r"\StringFileInfo\{:04X}{:04X}",
            u16::from_le_bytes([a, b]),
            u16::from_le_bytes([c, d])
        );
        let fields = (
            label(&block, &format!(r"{prefix}\ProductName"))?,
            label(&block, &format!(r"{prefix}\ProductVersion"))?,
        );
        require(identity.as_ref().is_none_or(|prior| *prior == fields))?;
        identity = Some(fields);
    }
    identity.ok_or(Issue::Integrity)
}

fn signed(path: &Path, file: &File) -> Result<SignedFile, Issue> {
    let mut wide: Vec<_> = path.as_os_str().encode_wide().collect();
    require(!wide.contains(&0))?;
    wide.push(0);
    let certificate = certificate(&wide, file)?;
    let (name, version) = metadata(&wide)?;
    Ok(SignedFile {
        certificate,
        name,
        version,
    })
}

impl Platform for Live {
    type Installation = Arc<Installation>;

    async fn installed(
        &self,
        product: Product,
        version: &str,
    ) -> Result<Self::Installation, Issue> {
        require(version == VERSION)?;
        super::worker(move |stop| {
            let (local, running) = source()?;
            let installed = Installation::inspect(&local, &running, product, VERSION, stop)?;
            super::checkpoint(stop)?;
            // Don't offer an in-app operation that this running image could
            // never authorize. Still verify both locked files at handoff.
            let host = installed.host()?;
            let identity = signed(&installed.running, &host)?;
            super::require(
                !identity.certificate.is_empty()
                    && identity.name == product.title()
                    && identity.version == VERSION,
            )?;
            super::checkpoint(stop)?;
            let (local, running) = source()?;
            installed.recheck(&local, &running)?;
            Ok(Arc::new(installed))
        })
        .await
        .map_err(|_| Issue::Unavailable)
    }

    async fn recheck(&self, installed: &Self::Installation) -> Result<(), Issue> {
        let installed = Arc::clone(installed);
        super::worker(move |_| {
            let (local, running) = source()?;
            installed.recheck(&local, &running)
        })
        .await
        .map_err(|_| Issue::Unavailable)
    }

    async fn verify(
        &self,
        image: Locked,
        installed: &Self::Installation,
        version: &str,
    ) -> Result<Locked, Issue> {
        let installed = Arc::clone(installed);
        let version = version.to_owned();
        super::worker(move |stop| {
            let product = installed.product;
            let current = signed(&installed.running, &installed.host()?)?;
            // The owner pins the installation. An installer-verification
            // worker outliving cancellation must not retain the whole slot.
            drop(installed);
            super::checkpoint(stop)?;
            let installer = signed(&image.path, &image.file)?;
            same_product(&current, &installer, product, VERSION, &version)?;
            Ok(image)
        })
        .await
    }

    fn launch(&self, image: &Locked, installed: &Self::Installation) -> Result<(), Issue> {
        // An absolute path, no shell, no user-supplied arguments. Keep the
        // read-only handle and directory guards alive through CreateProcess.
        let child = Command::new(&image.path)
            .current_dir(installed.running.parent().ok_or(Issue::Unavailable)?)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|_| Issue::Unavailable)?;
        drop(child);
        Ok(())
    }
}

#[cfg(test)]
#[test]
fn version_api_rejects_opaque_bytes_and_reads_the_optional_resource_only_probe() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("neko-version-fixture.dll");
    let wide: Vec<_> = path.as_os_str().encode_wide().chain([0]).collect();
    std::fs::write(&path, b"not a package").unwrap();
    assert_eq!(metadata(&wide), Err(Issue::Integrity));
    // Optional cross-toolchain smoke check. The file is copied into the
    // private fixture directory. No LoadLibrary, launch, or trust operation.
    if let Some(probe) = std::env::var_os("NEKO_TEST_VERSION_FIXTURE") {
        let source = Path::new(&probe);
        assert_eq!(source.file_name().unwrap(), "neko-version-fixture.dll");
        assert!(std::fs::metadata(source).unwrap().len() <= 1024 * 1024);
        std::fs::copy(source, &path).unwrap();
        let _lock = super::cache::lock(&path).unwrap();
        assert_eq!(
            metadata(&wide),
            Ok(("Neko Next Native".into(), "2.3.4-beta.5".into()))
        );
        println!("Verified resource-only product and prerelease metadata");
    }
}
