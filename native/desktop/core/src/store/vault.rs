//! Only the remembered device key ever reaches this boundary. There is no
//! plaintext fallback and no key from a backup is passed to this module.
use crate::{model::Issue, validate::valid_key};
use base64::{Engine, engine::general_purpose::STANDARD};
use zeroize::Zeroizing;

pub(super) trait Vault: Send + Sync {
    fn seal(&self, input: &[u8]) -> Result<Zeroizing<Vec<u8>>, Issue>;
    fn open(&self, input: &[u8]) -> Result<Zeroizing<Vec<u8>>, Issue>;
}

pub(super) fn system() -> Option<Box<dyn Vault>> {
    #[cfg(windows)]
    {
        // Probe the user-scoped provider once, using no account information.
        let probe = b"Neko Next Rust DPAPI capability";
        let vault = windows::Dpapi;
        let ciphertext = vault.seal(probe).ok()?;
        if !ciphertext.is_empty()
            && *ciphertext != *probe
            && *vault.open(&ciphertext).ok()? == *probe
        {
            return Some(Box::new(vault));
        }
    }
    None
}

// Domain separation also distinguishes these records from legacy agent or
// Electron vault payloads. Canonical endpoints and keys cannot contain NUL.
const HEADER: &[u8] = b"Neko Next Rust\0profile.v1\0";

pub(super) fn protect(vault: Option<&dyn Vault>, origin: &str, key: &str) -> Result<String, Issue> {
    let vault = vault.filter(|_| valid_key(key)).ok_or(Issue::Secret)?;
    let mut payload = Zeroizing::new(Vec::with_capacity(
        HEADER.len() + origin.len() + 1 + key.len(),
    ));
    payload.extend_from_slice(HEADER);
    payload.extend_from_slice(origin.as_bytes());
    payload.push(0);
    payload.extend_from_slice(key.as_bytes());

    let bytes = vault.seal(&payload)?;
    if bytes.is_empty() || bytes == payload || vault.open(&bytes)? != payload {
        return Err(Issue::Secret);
    }
    Ok(STANDARD.encode(&*bytes))
}

pub(super) fn reveal(
    vault: Option<&dyn Vault>,
    origin: &str,
    encoded: &str,
) -> Result<Zeroizing<String>, Issue> {
    let vault = vault.ok_or(Issue::Secret)?;
    let bytes = Zeroizing::new(STANDARD.decode(encoded).map_err(|_| Issue::Secret)?);
    if bytes.is_empty() || STANDARD.encode(&*bytes) != encoded {
        return Err(Issue::Secret);
    }
    let payload = vault.open(&bytes)?;
    if payload == bytes {
        return Err(Issue::Secret);
    }
    let key = payload
        .strip_prefix(HEADER)
        .and_then(|rest| rest.strip_prefix(origin.as_bytes()))
        .and_then(|rest| rest.strip_prefix(&[0]))
        .and_then(|rest| std::str::from_utf8(rest).ok())
        .filter(|value| valid_key(value))
        .ok_or(Issue::Secret)?;
    Ok(Zeroizing::new(key.to_owned()))
}

#[cfg(windows)]
mod windows {
    use super::*;
    use std::ptr;
    use windows_sys::Win32::{
        Foundation::LocalFree,
        Security::Cryptography::{
            CRYPT_INTEGER_BLOB, CRYPTPROTECT_UI_FORBIDDEN, CryptProtectData, CryptUnprotectData,
        },
    };
    use zeroize::Zeroize;

    pub(super) struct Dpapi;

    impl Vault for Dpapi {
        fn seal(&self, input: &[u8]) -> Result<Zeroizing<Vec<u8>>, Issue> {
            convert(input, true)
        }

        fn open(&self, input: &[u8]) -> Result<Zeroizing<Vec<u8>>, Issue> {
            convert(input, false)
        }
    }

    fn convert(input: &[u8], seal: bool) -> Result<Zeroizing<Vec<u8>>, Issue> {
        let data = CRYPT_INTEGER_BLOB {
            cbData: input.len().try_into().map_err(|_| Issue::Secret)?,
            pbData: input.as_ptr().cast_mut(),
        };
        let mut out = CRYPT_INTEGER_BLOB {
            cbData: 0,
            pbData: ptr::null_mut(),
        };
        // SAFETY: DPAPI treats data as input-only and borrows the slice for
        // the duration of the synchronous call. No prompt, no machine scope.
        let ok = unsafe {
            if seal {
                CryptProtectData(
                    &data,
                    ptr::null(),
                    ptr::null(),
                    ptr::null(),
                    ptr::null(),
                    CRYPTPROTECT_UI_FORBIDDEN,
                    &mut out,
                )
            } else {
                CryptUnprotectData(
                    &data,
                    ptr::null_mut(),
                    ptr::null(),
                    ptr::null(),
                    ptr::null(),
                    CRYPTPROTECT_UI_FORBIDDEN,
                    &mut out,
                )
            }
        };
        if ok == 0 || out.pbData.is_null() {
            return Err(Issue::Secret);
        }
        // SAFETY: a successful call transfers an exclusive LocalAlloc buffer
        // of cbData bytes. Copy once, wipe the native copy, then free exactly
        // once. Any later parsing failure also drops the zeroizing copy.
        let copy = unsafe {
            let data = std::slice::from_raw_parts_mut(out.pbData, out.cbData as usize);
            let copy = Zeroizing::new(data.to_vec());
            data.zeroize();
            LocalFree(out.pbData.cast());
            copy
        };
        Ok(copy)
    }
}
