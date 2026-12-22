//! Locally protected credential storage for remote backup providers (`remote-backup.secrets.bin`).

use std::{fs, path::Path};

use serde::{Deserialize, Serialize};

use crate::{
    config_io::atomic_write_private,
    error::{ZevanError, ZevanResult},
};

use super::types::RemoteBackupSecretFlags;

const DPAPI_MAGIC: &[u8; 5] = b"ZVDP1";

/// Stored secret fields for remote backup providers (never serialized into `config.json`).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RemoteBackupSecrets {
    #[serde(default)]
    pub webdav_password: Option<String>,
    #[serde(default)]
    pub s3_secret_access_key: Option<String>,
    #[serde(default)]
    pub github_token: Option<String>,
    #[serde(default)]
    pub encryption_passphrase: Option<String>,
}

impl RemoteBackupSecrets {
    /// Returns boolean presence flags without revealing raw secret values.
    pub(crate) fn flags(&self) -> RemoteBackupSecretFlags {
        RemoteBackupSecretFlags {
            has_password: self
                .webdav_password
                .as_deref()
                .is_some_and(|s| !s.is_empty()),
            has_secret_key: self
                .s3_secret_access_key
                .as_deref()
                .is_some_and(|s| !s.is_empty()),
            has_token: self.github_token.as_deref().is_some_and(|s| !s.is_empty()),
            has_passphrase: self
                .encryption_passphrase
                .as_deref()
                .is_some_and(|s| !s.is_empty()),
        }
    }

    /// Applies optional secret updates (`None` preserves, `Some("")` clears, `Some(val)` sets).
    pub(crate) fn apply_patch(
        &mut self,
        password: Option<String>,
        secret_key: Option<String>,
        token: Option<String>,
        passphrase: Option<String>,
    ) {
        apply_secret_field(&mut self.webdav_password, password);
        apply_secret_field(&mut self.s3_secret_access_key, secret_key);
        apply_secret_field(&mut self.github_token, token);
        apply_secret_field(&mut self.encryption_passphrase, passphrase);
    }

    /// Merges non-empty draft secrets in memory (`None` or `Some("")` keeps the stored value).
    pub(crate) fn apply_non_empty_patch(
        &mut self,
        password: Option<&str>,
        secret_key: Option<&str>,
        token: Option<&str>,
        passphrase: Option<&str>,
    ) {
        apply_non_empty_secret(&mut self.webdav_password, password);
        apply_non_empty_secret(&mut self.s3_secret_access_key, secret_key);
        apply_non_empty_secret(&mut self.github_token, token);
        apply_non_empty_secret(&mut self.encryption_passphrase, passphrase);
    }
}

fn apply_secret_field(slot: &mut Option<String>, incoming: Option<String>) {
    if let Some(val) = incoming {
        if val.is_empty() {
            *slot = None;
        } else {
            *slot = Some(val);
        }
    }
}

fn apply_non_empty_secret(slot: &mut Option<String>, incoming: Option<&str>) {
    if let Some(val) = incoming.filter(|s| !s.is_empty()) {
        *slot = Some(val.to_string());
    }
}

/// Loads remote backup secrets from `path`, returning defaults when the file does not exist.
pub(crate) fn load_remote_secrets(path: &Path) -> ZevanResult<RemoteBackupSecrets> {
    let raw = match fs::read(path) {
        Ok(bytes) => bytes,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            return Ok(RemoteBackupSecrets::default());
        }
        Err(err) => return Err(ZevanError::Io(err)),
    };
    if raw.is_empty() {
        return Ok(RemoteBackupSecrets::default());
    }
    let plain = unprotect_bytes(&raw)?;
    serde_json::from_slice(&plain).map_err(|e| {
        ZevanError::Internal(format!(
            "failed to decode protected remote backup secrets: {e}"
        ))
    })
}

/// Atomically persists remote backup secrets protected by DPAPI on Windows or `0600` mode on Unix.
pub(crate) fn save_remote_secrets(path: &Path, secrets: &RemoteBackupSecrets) -> ZevanResult<()> {
    let plain = serde_json::to_vec(secrets)
        .map_err(|e| ZevanError::Internal(format!("failed to serialize remote secrets: {e}")))?;
    let protected = protect_bytes(&plain)?;
    atomic_write_private(path, &protected)
}

#[cfg(windows)]
fn protect_bytes(plain: &[u8]) -> ZevanResult<Vec<u8>> {
    let encrypted = win_dpapi::dpapi_protect(plain)?;
    let mut out = Vec::with_capacity(DPAPI_MAGIC.len() + encrypted.len());
    out.extend_from_slice(DPAPI_MAGIC);
    out.extend_from_slice(&encrypted);
    Ok(out)
}

#[cfg(windows)]
fn unprotect_bytes(raw: &[u8]) -> ZevanResult<Vec<u8>> {
    let Some(body) = raw.strip_prefix(DPAPI_MAGIC) else {
        return Err(ZevanError::Internal(
            "corrupted remote backup credential store header".into(),
        ));
    };
    win_dpapi::dpapi_unprotect(body)
}

#[cfg(not(windows))]
fn protect_bytes(plain: &[u8]) -> ZevanResult<Vec<u8>> {
    let _ = DPAPI_MAGIC;
    Ok(plain.to_vec())
}

#[cfg(not(windows))]
fn unprotect_bytes(raw: &[u8]) -> ZevanResult<Vec<u8>> {
    let _ = DPAPI_MAGIC;
    Ok(raw.to_vec())
}

#[cfg(windows)]
#[allow(unsafe_code)]
mod win_dpapi {
    use std::ffi::c_void;

    use windows::Win32::{
        Foundation::{HLOCAL, LocalFree},
        Security::Cryptography::{
            CRYPT_INTEGER_BLOB, CRYPTPROTECT_UI_FORBIDDEN, CryptProtectData, CryptUnprotectData,
        },
    };

    use crate::error::{ZevanError, ZevanResult};

    /// Encrypts bytes scoped to the current Windows user via DPAPI.
    pub(super) fn dpapi_protect(plain: &[u8]) -> ZevanResult<Vec<u8>> {
        let mut input = plain.to_vec();
        let in_blob = CRYPT_INTEGER_BLOB {
            cbData: u32::try_from(input.len())
                .map_err(|_| ZevanError::Internal("secret payload too large for DPAPI".into()))?,
            pbData: input.as_mut_ptr(),
        };
        let mut out_blob = CRYPT_INTEGER_BLOB::default();
        // SAFETY: `in_blob` points to valid `input` memory for the duration of `CryptProtectData`.
        unsafe {
            CryptProtectData(
                &in_blob,
                None,
                None,
                None,
                None,
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut out_blob,
            )
        }
        .map_err(|e| ZevanError::Internal(format!("Windows DPAPI protect failed: {e}")))?;

        let result = if out_blob.pbData.is_null() || out_blob.cbData == 0 {
            Vec::new()
        } else {
            // SAFETY: `CryptProtectData` allocated `cbData` readable bytes at `pbData`.
            unsafe { std::slice::from_raw_parts(out_blob.pbData, out_blob.cbData as usize) }
                .to_vec()
        };
        if !out_blob.pbData.is_null() {
            // SAFETY: `out_blob.pbData` was allocated by `CryptProtectData` and freed via `LocalFree`.
            let _ = unsafe { LocalFree(Some(HLOCAL(out_blob.pbData as *mut c_void))) };
        }
        Ok(result)
    }

    /// Decrypts bytes previously protected by DPAPI for the current Windows user.
    pub(super) fn dpapi_unprotect(cipher: &[u8]) -> ZevanResult<Vec<u8>> {
        let mut input = cipher.to_vec();
        let in_blob = CRYPT_INTEGER_BLOB {
            cbData: u32::try_from(input.len())
                .map_err(|_| ZevanError::Internal("encrypted secret payload too large".into()))?,
            pbData: input.as_mut_ptr(),
        };
        let mut out_blob = CRYPT_INTEGER_BLOB::default();
        // SAFETY: `in_blob` points to valid `input` memory for the duration of `CryptUnprotectData`.
        unsafe {
            CryptUnprotectData(
                &in_blob,
                None,
                None,
                None,
                None,
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut out_blob,
            )
        }
        .map_err(|e| ZevanError::Internal(format!("Windows DPAPI unprotect failed: {e}")))?;

        let result = if out_blob.pbData.is_null() || out_blob.cbData == 0 {
            Vec::new()
        } else {
            // SAFETY: `CryptUnprotectData` allocated `cbData` readable bytes at `pbData`.
            unsafe { std::slice::from_raw_parts(out_blob.pbData, out_blob.cbData as usize) }
                .to_vec()
        };
        if !out_blob.pbData.is_null() {
            // SAFETY: `out_blob.pbData` was allocated by `CryptUnprotectData` and freed via `LocalFree`.
            let _ = unsafe { LocalFree(Some(HLOCAL(out_blob.pbData as *mut c_void))) };
        }
        Ok(result)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn remote_secrets_round_trip_patch_and_redact_flags() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("remote-backup.secrets.bin");

        assert_eq!(
            load_remote_secrets(&path).unwrap(),
            RemoteBackupSecrets::default()
        );

        let mut secrets = RemoteBackupSecrets::default();
        secrets.apply_patch(
            Some("test-dav-pass".into()),
            Some("test-s3-secret".into()),
            Some("test-gh-pat".into()),
            Some("test-enc-phrase".into()),
        );
        save_remote_secrets(&path, &secrets).unwrap();

        #[cfg(windows)]
        {
            let on_disk = fs::read(&path).unwrap();
            assert!(on_disk.starts_with(DPAPI_MAGIC));
            let text = String::from_utf8_lossy(&on_disk);
            assert!(!text.contains("test-dav-pass"));
            assert!(!text.contains("test-s3-secret"));
        }

        let loaded = load_remote_secrets(&path).unwrap();
        assert_eq!(loaded, secrets);
        let flags = loaded.flags();
        assert!(flags.has_password);
        assert!(flags.has_secret_key);
        assert!(flags.has_token);
        assert!(flags.has_passphrase);

        // None preserves, Some("") clears
        let mut updated = loaded;
        updated.apply_patch(None, Some(String::new()), None, Some(String::new()));
        let flags2 = updated.flags();
        assert!(flags2.has_password);
        assert!(!flags2.has_secret_key);
        assert!(flags2.has_token);
        assert!(!flags2.has_passphrase);
    }

    #[cfg(unix)]
    #[test]
    fn save_remote_secrets_enforces_0600_when_overwriting_looser_file() {
        use std::os::unix::fs::PermissionsExt;

        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("remote-backup.secrets.bin");
        fs::write(&path, b"legacy").unwrap();
        fs::set_permissions(&path, fs::Permissions::from_mode(0o644)).unwrap();

        let mut secrets = RemoteBackupSecrets::default();
        secrets.apply_patch(Some("secret-pass".into()), None, None, None);
        save_remote_secrets(&path, &secrets).unwrap();

        let mode = fs::metadata(&path).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600);
    }
}
