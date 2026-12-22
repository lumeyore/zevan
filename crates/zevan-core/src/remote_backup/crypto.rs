//! Optional client-side E2E backup encryption using Argon2id and AES-256-GCM.

use argon2::{Algorithm, Argon2, Params, Version};
use aws_lc_rs::aead::{AES_256_GCM, Aad, LessSafeKey, Nonce, UnboundKey};
use rand::Rng;

use crate::error::{ZevanError, ZevanResult};

/// Versioned magic prefix identifying an E2E-encrypted Zevan backup archive.
pub(crate) const BACKUP_CRYPTO_MAGIC: &[u8; 5] = b"ZVBK1";
const SALT_LEN: usize = 16;
const NONCE_LEN: usize = 12;
const KEY_LEN: usize = 32;
const HEADER_LEN: usize = BACKUP_CRYPTO_MAGIC.len() + SALT_LEN + NONCE_LEN;

// OWASP Argon2id interactive parameters: 19 MiB memory, 2 iterations, 1 lane
const ARGON2_M_COST_KIB: u32 = 19 * 1024;
const ARGON2_T_COST: u32 = 2;
const ARGON2_P_COST: u32 = 1;

/// Returns whether a byte buffer starts with the encrypted backup magic header.
pub(crate) fn is_encrypted_backup(bytes: &[u8]) -> bool {
    bytes.starts_with(BACKUP_CRYPTO_MAGIC)
}

/// Derives a 256-bit AES key from `passphrase` and `salt` via Argon2id.
fn derive_key(passphrase: &str, salt: &[u8; SALT_LEN]) -> ZevanResult<[u8; KEY_LEN]> {
    if passphrase.is_empty() {
        return Err(ZevanError::Validation(
            "encryption passphrase cannot be empty".into(),
        ));
    }
    let params = Params::new(
        ARGON2_M_COST_KIB,
        ARGON2_T_COST,
        ARGON2_P_COST,
        Some(KEY_LEN),
    )
    .map_err(|e| ZevanError::Internal(format!("invalid Argon2id parameters: {e}")))?;
    let mut memory = vec![argon2::Block::default(); params.block_count()];
    let argon2 = Argon2::new(Algorithm::Argon2id, Version::V0x13, params);
    let mut key = [0u8; KEY_LEN];
    argon2
        .hash_password_into_with_memory(passphrase.as_bytes(), salt, &mut key, &mut memory)
        .map_err(|e| ZevanError::Internal(format!("key derivation failed: {e}")))?;
    Ok(key)
}

fn cipher(key: &[u8]) -> ZevanResult<LessSafeKey> {
    UnboundKey::new(&AES_256_GCM, key)
        .map(LessSafeKey::new)
        .map_err(|_| ZevanError::Internal("invalid backup key".into()))
}

/// Encrypts raw backup bytes into the `ZVBK1 || salt || nonce || ciphertext` format.
pub(crate) fn encrypt_backup_bytes(plaintext: &[u8], passphrase: &str) -> ZevanResult<Vec<u8>> {
    let mut rng = rand::rng();
    let mut salt = [0u8; SALT_LEN];
    let mut nonce_bytes = [0u8; NONCE_LEN];
    rng.fill_bytes(&mut salt);
    rng.fill_bytes(&mut nonce_bytes);

    let key_bytes = derive_key(passphrase, &salt)?;
    let cipher = cipher(&key_bytes)?;
    let nonce = Nonce::assume_unique_for_key(nonce_bytes);
    let mut aad = Vec::with_capacity(BACKUP_CRYPTO_MAGIC.len() + SALT_LEN);
    aad.extend_from_slice(BACKUP_CRYPTO_MAGIC);
    aad.extend_from_slice(&salt);

    let mut ciphertext = plaintext.to_vec();
    cipher
        .seal_in_place_append_tag(nonce, Aad::from(&aad), &mut ciphertext)
        .map_err(|_| ZevanError::Internal("backup encryption failed".into()))?;

    let mut out = Vec::with_capacity(HEADER_LEN + ciphertext.len());
    out.extend_from_slice(BACKUP_CRYPTO_MAGIC);
    out.extend_from_slice(&salt);
    out.extend_from_slice(&nonce_bytes);
    out.extend_from_slice(&ciphertext);
    Ok(out)
}

/// Decrypts a `ZVBK1` encrypted backup archive, rejecting wrong passphrases or tampering.
pub(crate) fn decrypt_backup_bytes(encrypted: &[u8], passphrase: &str) -> ZevanResult<Vec<u8>> {
    if encrypted.len() <= HEADER_LEN || !is_encrypted_backup(encrypted) {
        return Err(ZevanError::Validation(
            "invalid encrypted backup archive header".into(),
        ));
    }
    let mut salt = [0u8; SALT_LEN];
    salt.copy_from_slice(
        &encrypted[BACKUP_CRYPTO_MAGIC.len()..BACKUP_CRYPTO_MAGIC.len() + SALT_LEN],
    );
    let nonce_start = BACKUP_CRYPTO_MAGIC.len() + SALT_LEN;
    let nonce = Nonce::try_assume_unique_for_key(&encrypted[nonce_start..HEADER_LEN])
        .map_err(|_| ZevanError::Validation("invalid backup nonce".into()))?;
    let mut ciphertext = encrypted[HEADER_LEN..].to_vec();
    let cipher = cipher(&derive_key(passphrase, &salt)?)?;
    let mut aad = Vec::with_capacity(BACKUP_CRYPTO_MAGIC.len() + SALT_LEN);
    aad.extend_from_slice(BACKUP_CRYPTO_MAGIC);
    aad.extend_from_slice(&salt);

    cipher
        .open_in_place(nonce, Aad::from(&aad), &mut ciphertext)
        .map(|bytes| bytes.to_vec())
        .map_err(|_| {
            ZevanError::Validation(
                "failed to decrypt backup: invalid passphrase or corrupted archive".into(),
            )
        })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn crypto_round_trip_and_wrong_passphrase_and_tamper_rejection() {
        // Independent Argon2id + AES-GCM fixture for the original ZVBK1 format.
        assert_eq!(
            decrypt_backup_bytes(
                &[
                    90, 86, 66, 75, 49, 0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 0, 1,
                    2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 39, 196, 78, 49, 237, 230, 42, 215, 202, 151,
                    252, 192, 96, 77, 74, 54, 145, 22, 4, 238, 200, 7
                ],
                "fixture"
            )
            .unwrap(),
            b"compat"
        );
        let payload = br#"{"schemaVersion":2,"global":{"upstreams":{}}}"#;
        let enc = encrypt_backup_bytes(payload, "correct-horse-battery").unwrap();
        assert!(is_encrypted_backup(&enc));
        assert_ne!(&enc[HEADER_LEN..], payload);

        let dec = decrypt_backup_bytes(&enc, "correct-horse-battery").unwrap();
        assert_eq!(dec, payload);

        // Wrong passphrase must fail
        assert!(decrypt_backup_bytes(&enc, "wrong-passphrase").is_err());

        // Tampered ciphertext must fail authentication
        let mut tampered = enc.clone();
        let last = tampered.len() - 1;
        tampered[last] ^= 0xFF;
        assert!(decrypt_backup_bytes(&tampered, "correct-horse-battery").is_err());

        // Empty passphrase is rejected
        assert!(encrypt_backup_bytes(payload, "").is_err());
    }
}
