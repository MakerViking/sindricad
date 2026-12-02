//! Where the assistant's API keys live: the OS keychain (macOS Keychain,
//! Windows Credential Manager, the Secret Service on Linux, which KWallet and
//! GNOME Keyring both provide), through the `keyring` crate.
//!
//! When no secret service answers (a bare window manager, a container), the
//! user may opt in to a file instead: mode 0600 in the app's config folder,
//! with the warning that any program running as them can read it. Never the
//! webview, never localStorage, never a log line.
//!
//! The webview can WRITE a key and ask WHETHER one is stored; it can never read
//! one back. Only the request builder (wire.rs `RequestCtx::key`) sees it.
//!
//! Errors never carry the secret: keyring's `BadEncoding` / `BadDataFormat`
//! hold the stored bytes, so they are mapped to plain words here and never
//! formatted with `{:?}`.

use std::collections::BTreeMap;
use std::path::PathBuf;

/// The keychain service name every key is stored under.
pub const SERVICE: &str = "SindriCAD assistant";

/// Longest key accepted. Real ones are under 300 characters.
pub const MAX_KEY_CHARS: usize = 4096;

#[derive(Debug, Clone, PartialEq)]
pub enum KeyError {
    /// No keychain answered: the panel offers the file instead.
    NoKeychain(String),
    Failed(String),
}

impl KeyError {
    pub fn code(&self) -> &'static str {
        match self {
            KeyError::NoKeychain(_) => "noKeychain",
            KeyError::Failed(_) => "keyStoreFailed",
        }
    }
    pub fn message(&self) -> &str {
        match self {
            KeyError::NoKeychain(m) | KeyError::Failed(m) => m,
        }
    }
}

pub trait SecretStore: Send + Sync {
    fn set(&self, account: &str, secret: &str) -> Result<(), KeyError>;
    fn get(&self, account: &str) -> Result<Option<String>, KeyError>;
    fn delete(&self, account: &str) -> Result<(), KeyError>;
}

/// The OS keychain. Blocking (D-Bus on Linux, and a keychain may ask the user
/// to unlock it): call from a blocking thread, never the UI thread.
pub struct OsKeychain;

fn map_err(e: keyring::Error) -> KeyError {
    use keyring::Error as E;
    match e {
        // Display of these is the platform's own message (no secret in it)
        E::NoStorageAccess(p) => KeyError::NoKeychain(format!("the keychain is locked or refused access ({p})")),
        E::PlatformFailure(p) => KeyError::NoKeychain(format!("no keychain answered ({p})")),
        E::NoDefaultStore => KeyError::NoKeychain("no keychain service is running".into()),
        // these two carry the stored bytes: say nothing about them
        E::BadEncoding(_) | E::BadDataFormat(..) => KeyError::Failed("the stored key could not be read".into()),
        E::TooLong(..) => KeyError::Failed("the key is too long for the keychain".into()),
        _ => KeyError::Failed("the keychain refused the request".into()),
    }
}

impl SecretStore for OsKeychain {
    fn set(&self, account: &str, secret: &str) -> Result<(), KeyError> {
        keyring::Entry::new(SERVICE, account).map_err(map_err)?.set_password(secret).map_err(map_err)
    }
    fn get(&self, account: &str) -> Result<Option<String>, KeyError> {
        match keyring::Entry::new(SERVICE, account).map_err(map_err)?.get_password() {
            Ok(k) => Ok(Some(k)),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(e) => Err(map_err(e)),
        }
    }
    fn delete(&self, account: &str) -> Result<(), KeyError> {
        match keyring::Entry::new(SERVICE, account).map_err(map_err)?.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(e) => Err(map_err(e)),
        }
    }
}

/// The opt-in fallback: `{account: key}` as JSON, mode 0600 from the moment it
/// exists (the write_handshake rule in agent_ipc.rs), replaced atomically.
pub struct FileStore {
    pub path: PathBuf,
}

impl FileStore {
    fn read(&self) -> Result<BTreeMap<String, String>, KeyError> {
        match std::fs::read_to_string(&self.path) {
            Ok(t) => serde_json::from_str(&t).map_err(|_| KeyError::Failed("the key file is damaged; clear the key and enter it again".into())),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(BTreeMap::new()),
            Err(e) => Err(KeyError::Failed(format!("the key file could not be read ({})", e.kind()))),
        }
    }

    fn write(&self, map: &BTreeMap<String, String>) -> Result<(), KeyError> {
        use std::io::Write;
        let text = serde_json::to_string(map).map_err(|_| KeyError::Failed("could not encode the key file".into()))?;
        if let Some(dir) = self.path.parent() {
            std::fs::create_dir_all(dir).map_err(|e| KeyError::Failed(format!("the config folder could not be made ({})", e.kind())))?;
        }
        let tmp = self.path.with_extension("tmp");
        let _ = std::fs::remove_file(&tmp);
        let mut opts = std::fs::OpenOptions::new();
        opts.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }
        let mut f = opts.open(&tmp).map_err(|e| KeyError::Failed(format!("the key file could not be written ({})", e.kind())))?;
        f.write_all(text.as_bytes()).map_err(|e| KeyError::Failed(format!("the key file could not be written ({})", e.kind())))?;
        drop(f);
        std::fs::rename(&tmp, &self.path).map_err(|e| KeyError::Failed(format!("the key file could not be written ({})", e.kind())))
    }
}

impl SecretStore for FileStore {
    fn set(&self, account: &str, secret: &str) -> Result<(), KeyError> {
        let mut m = self.read()?;
        m.insert(account.to_string(), secret.to_string());
        self.write(&m)
    }
    fn get(&self, account: &str) -> Result<Option<String>, KeyError> {
        Ok(self.read()?.get(account).cloned())
    }
    fn delete(&self, account: &str) -> Result<(), KeyError> {
        let mut m = self.read()?;
        if m.remove(account).is_some() {
            self.write(&m)?;
        }
        Ok(())
    }
}

/// A key as typed: trimmed, one line, printable, not absurdly long.
pub fn clean_key(raw: &str) -> Result<String, &'static str> {
    let k = raw.trim();
    if k.is_empty() {
        return Err("the key is empty");
    }
    if k.chars().count() > MAX_KEY_CHARS {
        return Err("that is too long to be an API key");
    }
    if k.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return Err("an API key has no spaces or line breaks");
    }
    Ok(k.to_string())
}

/// The account a key is stored under: the wire format and the host, so an
/// OpenAI key and an OpenRouter key (both Chat Completions) live side by side.
pub fn account(format: &str, host: &str) -> String {
    format!("{format}@{host}")
}

#[cfg(test)]
pub mod tests {
    use super::*;
    use std::sync::Mutex;

    /// An in-memory keychain for tests: the real one is never touched by a
    /// test (it could pop an unlock dialog on the desktop).
    #[derive(Default)]
    pub struct MemStore {
        pub map: Mutex<BTreeMap<String, String>>,
        pub unavailable: bool,
    }

    impl SecretStore for MemStore {
        fn set(&self, a: &str, s: &str) -> Result<(), KeyError> {
            if self.unavailable {
                return Err(KeyError::NoKeychain("no keychain service is running".into()));
            }
            self.map.lock().unwrap().insert(a.into(), s.into());
            Ok(())
        }
        fn get(&self, a: &str) -> Result<Option<String>, KeyError> {
            if self.unavailable {
                return Err(KeyError::NoKeychain("no keychain service is running".into()));
            }
            Ok(self.map.lock().unwrap().get(a).cloned())
        }
        fn delete(&self, a: &str) -> Result<(), KeyError> {
            self.map.lock().unwrap().remove(a);
            Ok(())
        }
    }

    fn dir(tag: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("sindri-keystore-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        d
    }

    #[test]
    fn the_file_store_round_trips_and_is_owner_only() {
        let d = dir("rt");
        let fs = FileStore { path: d.join("assistant-keys.json") };
        assert_eq!(fs.get("anthropic@api.anthropic.com").unwrap(), None);
        fs.set("anthropic@api.anthropic.com", "sk-test-1").unwrap();
        fs.set("openaiChat@openrouter.ai", "sk-test-2").unwrap();
        assert_eq!(fs.get("anthropic@api.anthropic.com").unwrap().as_deref(), Some("sk-test-1"));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&fs.path).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600);
        }
        fs.delete("anthropic@api.anthropic.com").unwrap();
        assert_eq!(fs.get("anthropic@api.anthropic.com").unwrap(), None);
        assert_eq!(fs.get("openaiChat@openrouter.ai").unwrap().as_deref(), Some("sk-test-2"));
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn a_damaged_key_file_says_so_without_its_contents() {
        let d = dir("bad");
        std::fs::create_dir_all(&d).unwrap();
        let fs = FileStore { path: d.join("k.json") };
        std::fs::write(&fs.path, "sk-secret-not-json").unwrap();
        let e = fs.get("a").unwrap_err();
        assert!(!e.message().contains("sk-secret"));
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn keys_are_trimmed_and_checked() {
        assert_eq!(clean_key("  sk-abc \n").unwrap(), "sk-abc");
        assert!(clean_key("").is_err());
        assert!(clean_key("sk a").is_err());
        assert!(clean_key(&"x".repeat(MAX_KEY_CHARS + 1)).is_err());
    }

    #[test]
    fn bad_bytes_from_the_keychain_never_reach_the_message() {
        let e = map_err(keyring::Error::BadEncoding(b"sk-live-secret".to_vec()));
        assert!(!format!("{e:?}").contains("sk-live"));
    }
}
