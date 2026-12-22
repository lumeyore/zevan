//! Secret token newtype preventing plaintext leaks in logs and debug output.

use std::{fmt, ops::Deref};

use rand::Rng;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

/// Formats a redacted token suffix as `···xxxx`.
pub fn token_suffix(token: &str) -> String {
    let chars: Vec<char> = token.chars().collect();
    let tail: String = if chars.len() >= 4 {
        chars[chars.len() - 4..].iter().collect()
    } else {
        chars.into_iter().collect()
    };
    format!("···{tail}")
}

/// Generates a cryptographically random hex token with the given prefix.
pub(crate) fn generate_random_token(prefix: &str) -> SecretToken {
    let mut bytes = [0u8; 24];
    rand::rng().fill_bytes(&mut bytes);
    let mut out = String::from(prefix);
    for b in bytes {
        use std::fmt::Write;
        let _ = write!(&mut out, "{b:02x}");
    }
    SecretToken::new(out)
}

/// Generates a cryptographically random UUID v4 string.
pub(crate) fn generate_uuid_v4() -> String {
    uuid::Uuid::new_v4().to_string()
}

/// Computes the lowercase hex SHA-256 digest of a byte slice.
pub(crate) fn sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    let digest = hasher.finalize();
    let mut out = String::with_capacity(digest.len() * 2);
    for b in digest {
        use std::fmt::Write;
        let _ = write!(&mut out, "{b:02x}");
    }
    out
}

/// Wrapper for secret tokens that renders only a redacted suffix or placeholder in `Debug`.
#[derive(Clone, Default, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(transparent)]
pub struct SecretToken(String);

impl SecretToken {
    /// Wraps a raw secret token string.
    pub fn new(raw: impl Into<String>) -> Self {
        Self(raw.into())
    }

    /// Explicitly exposes the underlying plaintext token.
    pub fn expose(&self) -> &str {
        self.0.as_str()
    }

    /// Consumes the wrapper and returns the underlying plaintext token.
    pub fn into_inner(self) -> String {
        self.0
    }

    /// Returns the redacted token suffix.
    pub fn suffix(&self) -> String {
        token_suffix(&self.0)
    }
}

impl fmt::Debug for SecretToken {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let trimmed = self.0.trim();
        if trimmed.chars().count() < 8 {
            f.write_str("SecretToken(<REDACTED>)")
        } else {
            write!(f, "SecretToken({})", token_suffix(trimmed))
        }
    }
}

impl Deref for SecretToken {
    type Target = str;

    fn deref(&self) -> &Self::Target {
        self.0.as_str()
    }
}

impl AsRef<str> for SecretToken {
    fn as_ref(&self) -> &str {
        self.0.as_str()
    }
}

impl From<String> for SecretToken {
    fn from(value: String) -> Self {
        Self(value)
    }
}

impl From<&str> for SecretToken {
    fn from(value: &str) -> Self {
        Self(value.to_string())
    }
}

impl PartialEq<str> for SecretToken {
    fn eq(&self, other: &str) -> bool {
        self.0 == other
    }
}

impl PartialEq<&str> for SecretToken {
    fn eq(&self, other: &&str) -> bool {
        self.0 == *other
    }
}

impl PartialEq<String> for SecretToken {
    fn eq(&self, other: &String) -> bool {
        self.0 == *other
    }
}

impl PartialEq<SecretToken> for String {
    fn eq(&self, other: &SecretToken) -> bool {
        *self == other.0
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::{AppConfig, EntryToken};

    #[test]
    fn secret_token_debug_masks_plaintext_and_preserves_transparent_json() {
        let long = SecretToken::from("zv_adm_demo_secret_token_9876");
        let debug_out = format!("{long:?}");
        assert_eq!(debug_out, "SecretToken(···9876)");
        assert!(!debug_out.contains("zv_adm_demo"));
        assert!(!debug_out.contains("secret_token"));

        let short = SecretToken::from("short");
        assert_eq!(format!("{short:?}"), "SecretToken(<REDACTED>)");
        assert!(!format!("{short:?}").contains("short"));

        let empty = SecretToken::default();
        assert_eq!(format!("{empty:?}"), "SecretToken(<REDACTED>)");

        let json = serde_json::to_string(&long).unwrap();
        assert_eq!(json, "\"zv_adm_demo_secret_token_9876\"");
        let parsed: SecretToken = serde_json::from_str(&json).unwrap();
        assert_eq!(parsed, long);
        assert_eq!(parsed.expose(), "zv_adm_demo_secret_token_9876");
    }

    #[test]
    fn app_config_and_entry_token_debug_never_expose_plaintext_tokens() {
        let mut cfg = AppConfig::generate_default();
        cfg.admin_token = SecretToken::from("zv_adm_alpha_secret_1122");
        cfg.entry_tokens.push(EntryToken {
            name: "demo-client".into(),
            token: SecretToken::from("zv_ent_beta_secret_3344"),
            agent: Some("claude-code".into()),
            client_kind: Some("claude-code".into()),
            color: Some("#2ead94".into()),
        });

        let dumped = format!("{cfg:?}");
        assert!(!dumped.contains("zv_adm_alpha_secret_1122"));
        assert!(!dumped.contains("zv_ent_beta_secret_3344"));
        assert!(dumped.contains("SecretToken(···1122)"));
        assert!(dumped.contains("SecretToken(···3344)"));
    }
}
