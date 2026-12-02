//! The assistant's settings: whether Labs has it on, which provider and model
//! (the user must pick a model: there is no default, decision 9), effort, the
//! caps, which hosts the user agreed to send to, and whether keys may live in a
//! file. NEVER the key itself: that is keystore.rs.
//!
//! Kept in `<app data>/assistant/settings.json`, written beside and renamed
//! over, read leniently (a mangled file is the defaults, assistant off).

use std::net::IpAddr;
use std::path::Path;

use serde::{Deserialize, Serialize};

pub const FORMATS: &[&str] = &["anthropic", "openaiChat", "openaiResponses"];
pub const EFFORTS: &[&str] = &["low", "medium", "high"];

/// Plan 4.3 caps. Output tokens default to 64K rather than the plan's 128K:
/// the reference's default for a streamed request, and models whose own cap is
/// lower reject a larger value outright.
pub const DEFAULT_MAX_TOOL_CALLS: u32 = 40;
pub const DEFAULT_MAX_USD: f64 = 2.0;
pub const DEFAULT_MAX_OUTPUT_TOKENS: u32 = 64_000;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Provider {
    /// The wire format: anthropic, openaiChat, openaiResponses.
    pub format: String,
    pub base_url: String,
    /// Required, and never filled in for the user.
    pub model: String,
    /// low / medium / high, or None for the provider's own default.
    #[serde(default)]
    pub effort: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Settings {
    /// Labs: the assistant exists at all. Off by default; while off, nothing
    /// in this module makes a network call or reads a key.
    pub enabled: bool,
    pub provider: Option<Provider>,
    pub max_tool_calls: u32,
    pub max_usd: f64,
    pub max_output_tokens: u32,
    /// Hosts the user agreed to send their messages and model data to.
    pub consented_hosts: Vec<String>,
    /// The user opted in to keeping keys in a 0600 file (no keychain here).
    pub key_file: bool,
}

impl Default for Settings {
    fn default() -> Self {
        Settings {
            enabled: false,
            provider: None,
            max_tool_calls: DEFAULT_MAX_TOOL_CALLS,
            max_usd: DEFAULT_MAX_USD,
            max_output_tokens: DEFAULT_MAX_OUTPUT_TOKENS,
            consented_hosts: vec![],
            key_file: false,
        }
    }
}

pub fn load(path: &Path) -> Settings {
    std::fs::read_to_string(path)
        .ok()
        .and_then(|t| serde_json::from_str::<Settings>(&t).ok())
        .map(|s| sanitize(s).unwrap_or_default())
        .unwrap_or_default()
}

pub fn save(path: &Path, s: &Settings) -> Result<(), String> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    }
    let tmp = path.with_extension("json.tmp");
    let text = serde_json::to_string_pretty(s).map_err(|e| e.to_string())?;
    std::fs::write(&tmp, text).map_err(|e| e.to_string())?;
    std::fs::rename(&tmp, path).map_err(|e| e.to_string())
}

/// The host of a base URL, lowercased.
pub fn host(base_url: &str) -> Option<String> {
    let u = reqwest::Url::parse(base_url).ok()?;
    u.host_str().map(|h| h.trim_start_matches('[').trim_end_matches(']').to_ascii_lowercase())
}

/// On this machine or the local network: what the consent card calls
/// "stays on your network", and what may be reached over plain http.
pub fn is_local(host: &str) -> bool {
    if host == "localhost" || host.ends_with(".localhost") || host.ends_with(".local") || host.ends_with(".lan") || host.ends_with(".home.arpa") {
        return true;
    }
    match host.parse::<IpAddr>() {
        Ok(IpAddr::V4(ip)) => ip.is_loopback() || ip.is_private() || ip.is_link_local(),
        Ok(IpAddr::V6(ip)) => {
            ip.is_loopback() || (ip.segments()[0] & 0xfe00) == 0xfc00 || (ip.segments()[0] & 0xffc0) == 0xfe80
        }
        Err(_) => false,
    }
}

/// The provider's own API, where its extra features (fallbacks, cache keys,
/// eager tool streaming) and list prices apply.
pub fn is_official(format: &str, host: &str) -> bool {
    match format {
        "anthropic" => host == "api.anthropic.com",
        _ => host == "api.openai.com",
    }
}

fn clean_text(s: &str, max: usize) -> Option<String> {
    let t = s.trim();
    if t.is_empty() || t.chars().count() > max || t.chars().any(char::is_control) {
        return None;
    }
    Some(t.to_string())
}

pub fn check_provider(p: &Provider) -> Result<Provider, (&'static str, String)> {
    if !FORMATS.contains(&p.format.as_str()) {
        return Err(("badFormat", format!("unknown wire format {:?}", p.format)));
    }
    let url = reqwest::Url::parse(p.base_url.trim()).map_err(|_| ("badUrl", "that is not a web address".to_string()))?;
    let h = host(url.as_str()).ok_or(("badUrl", "the address has no host".to_string()))?;
    match url.scheme() {
        "https" => {}
        // plain http only where it never leaves the machine or the LAN
        "http" if is_local(&h) => {}
        "http" => return Err(("insecureUrl", "use https for a provider outside your network".to_string())),
        _ => return Err(("badUrl", "the address must start with https://".to_string())),
    }
    if !url.username().is_empty() || url.password().is_some() || url.query().is_some() {
        return Err(("badUrl", "put the key in the key field, not in the address".to_string()));
    }
    let model = clean_text(&p.model, 200).ok_or(("noModel", "pick a model".to_string()))?;
    let effort = match p.effort.as_deref().map(str::trim) {
        None | Some("") => None,
        Some(e) if EFFORTS.contains(&e) => Some(e.to_string()),
        Some(e) => return Err(("badEffort", format!("unknown effort {e:?}"))),
    };
    Ok(Provider { format: p.format.clone(), base_url: url.as_str().trim_end_matches('/').to_string(), model, effort })
}

/// Clamp the caps and drop what does not check, so a hand-edited file cannot
/// switch the caps off.
pub fn sanitize(mut s: Settings) -> Result<Settings, (&'static str, String)> {
    s.provider = match s.provider {
        Some(p) => Some(check_provider(&p)?),
        None => None,
    };
    s.max_tool_calls = s.max_tool_calls.clamp(1, 500);
    s.max_usd = if s.max_usd.is_finite() { s.max_usd.clamp(0.0, 1000.0) } else { DEFAULT_MAX_USD };
    s.max_output_tokens = s.max_output_tokens.clamp(1024, 128_000);
    s.consented_hosts.retain(|h| !h.is_empty() && h.len() < 256);
    s.consented_hosts.sort();
    s.consented_hosts.dedup();
    Ok(s)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn prov(url: &str, model: &str) -> Provider {
        Provider { format: "openaiChat".into(), base_url: url.into(), model: model.into(), effort: None }
    }

    #[test]
    fn there_is_no_default_model() {
        assert_eq!(check_provider(&prov("https://api.openai.com/v1", "  ")).unwrap_err().0, "noModel");
        assert!(Settings::default().provider.is_none());
    }

    #[test]
    fn plain_http_only_on_this_machine_or_the_lan() {
        assert!(check_provider(&prov("http://localhost:11434/v1", "llama3")).is_ok());
        assert!(check_provider(&prov("http://192.168.1.20:1234/v1", "m")).is_ok());
        assert!(check_provider(&prov("http://[::1]:8080/v1", "m")).is_ok());
        assert_eq!(check_provider(&prov("http://example.com/v1", "m")).unwrap_err().0, "insecureUrl");
        assert_eq!(check_provider(&prov("https://u:p@example.com/v1", "m")).unwrap_err().0, "badUrl");
        assert_eq!(check_provider(&prov("https://example.com/v1?key=x", "m")).unwrap_err().0, "badUrl");
        assert_eq!(check_provider(&prov("file:///etc/passwd", "m")).unwrap_err().0, "badUrl");
    }

    #[test]
    fn local_hosts() {
        for h in ["localhost", "127.0.0.1", "10.0.0.5", "172.16.3.4", "192.168.0.2", "::1", "fd00::1", "box.local"] {
            assert!(is_local(h), "{h}");
        }
        for h in ["api.openai.com", "8.8.8.8", "172.32.0.1", "openrouter.ai"] {
            assert!(!is_local(h), "{h}");
        }
    }

    #[test]
    fn a_hand_edited_file_cannot_lift_the_caps() {
        let s = Settings { max_tool_calls: 0, max_usd: f64::NAN, max_output_tokens: 10_000_000, ..Default::default() };
        let s = sanitize(s).unwrap();
        assert_eq!((s.max_tool_calls, s.max_usd, s.max_output_tokens), (1, DEFAULT_MAX_USD, 128_000));
    }

    #[test]
    fn settings_round_trip_and_a_mangled_file_is_off() {
        let dir = std::env::temp_dir().join(format!("sindri-assistant-settings-{}", std::process::id()));
        let path = dir.join("settings.json");
        let s = Settings {
            enabled: true,
            provider: Some(Provider { format: "anthropic".into(), base_url: "https://api.anthropic.com".into(), model: "claude-opus-5-5".into(), effort: Some("medium".into()) }),
            consented_hosts: vec!["api.anthropic.com".into()],
            ..Default::default()
        };
        save(&path, &s).unwrap();
        assert_eq!(load(&path), s);
        std::fs::write(&path, "{not json").unwrap();
        assert_eq!(load(&path), Settings::default());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
