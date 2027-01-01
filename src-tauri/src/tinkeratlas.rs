//! TinkerAtlas account + publish layer — all tinkeratlas.com HTTP happens HERE,
//! on the native side. The webview never talks to tinkeratlas.com (its CSP
//! connect-src is localhost-only, by design); it calls these commands and Rust
//! owns the network, the desktop token, and the identity cache — the same
//! privilege split printer.rs uses for LAN Moonraker access.
//!
//! The desktop token (`ta_scad_…`, minted on tinkeratlas.com/sindricad/connect)
//! is stored with the cached identity in `app_data_dir()/tinkeratlas.json`,
//! written atomically (tmp + rename) and chmod 600 on unix. Signed-out is the
//! normal state: every command except `ta_publish` works without an account.

use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager};

/// Compile-time override for staging/local testing:
/// `SINDRICAD_TA_BASE=http://localhost:3000 cargo tauri dev`.
const BASE: &str = match option_env!("SINDRICAD_TA_BASE") {
    Some(s) => s,
    None => "https://tinkeratlas.com",
};

// --- error taxonomy (mapped to toasts on the frontend) ------------------------

#[derive(Serialize, Clone, Copy, Debug, PartialEq, Eq)]
pub enum TaErrCode {
    Unreachable,
    Unauthorized,
    Rejected,
    Protocol,
    Config,
    /// The request (or the wait for the browser sign-in) ran out of time.
    TimedOut,
    /// HTTP 429.
    RateLimited,
    TitleLength,
    DocumentTooLarge,
}

#[derive(Serialize, Clone, Debug)]
pub struct TaError {
    pub code: TaErrCode,
    pub message: String,
}

impl TaError {
    fn new(code: TaErrCode, message: impl Into<String>) -> Self {
        Self { code, message: message.into() }
    }
}

type TResult<T> = Result<T, TaError>;

// --- account store -------------------------------------------------------------

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct TaUser {
    pub id: String,
    pub username: String,
    pub display_name: String,
    pub avatar_url: String,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
struct Account {
    token: String,
    user: TaUser,
}

fn account_path(app: &AppHandle) -> TResult<PathBuf> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| TaError::new(TaErrCode::Config, e.to_string()))?;
    std::fs::create_dir_all(&dir).map_err(|e| TaError::new(TaErrCode::Config, e.to_string()))?;
    Ok(dir.join("tinkeratlas.json"))
}

fn read_account(app: &AppHandle) -> TResult<Option<Account>> {
    let path = account_path(app)?;
    match std::fs::read_to_string(&path) {
        Ok(s) => serde_json::from_str(&s)
            .map(Some)
            .map_err(|e| TaError::new(TaErrCode::Config, format!("tinkeratlas.json: {e}"))),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(TaError::new(TaErrCode::Config, e.to_string())),
    }
}

fn write_account(app: &AppHandle, account: &Account) -> TResult<()> {
    let path = account_path(app)?;
    let tmp = path.with_extension("json.tmp");
    let json = serde_json::to_string_pretty(account)
        .map_err(|e| TaError::new(TaErrCode::Config, e.to_string()))?;
    std::fs::write(&tmp, json).map_err(|e| TaError::new(TaErrCode::Config, e.to_string()))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o600));
    }
    std::fs::rename(&tmp, &path).map_err(|e| TaError::new(TaErrCode::Config, e.to_string()))
}

// --- helpers --------------------------------------------------------------------

/// The connection gets its own, shorter limit. Without one, a network that
/// swallows the connection runs into the total and looks like a slow server.
fn http(timeout: Duration) -> TResult<reqwest::Client> {
    reqwest::Client::builder()
        .timeout(timeout)
        .connect_timeout((timeout * 4 / 5).min(Duration::from_secs(20)))
        .build()
        .map_err(|e| TaError::new(TaErrCode::Protocol, e.to_string()))
}

/// A request that never got an answer. Running out of time is its own code: an
/// upload can time out on a working connection, and "check your connection"
/// sends the user after the wrong problem. A connection that never opened is
/// unreachable however it failed, and nothing was sent.
fn send_failed(e: reqwest::Error) -> TaError {
    let code = if e.is_timeout() && !e.is_connect() {
        TaErrCode::TimedOut
    } else {
        TaErrCode::Unreachable
    };
    TaError::new(code, e.to_string())
}

/// What the user is told about a refused request: the server's own one-line
/// `error` when it sent one ("Model file exceeds maximum for stl (100MB)"),
/// else the bare status. Never the raw body, which from a proxy is a page of
/// HTML.
fn rejection(status: reqwest::StatusCode, body: &str) -> TaError {
    if status == reqwest::StatusCode::TOO_MANY_REQUESTS {
        return TaError::new(TaErrCode::RateLimited, "too many requests");
    }
    let reason = serde_json::from_str::<serde_json::Value>(body)
        .ok()
        .and_then(|v| v.get("error")?.as_str().map(|s| s.trim().to_string()))
        .filter(|s| !s.is_empty() && s.chars().count() <= 200 && !s.chars().any(char::is_control));
    TaError::new(TaErrCode::Rejected, reason.unwrap_or_else(|| format!("HTTP {}", status.as_u16())))
}

/// `rejection` for a live response, with the start of the body written to
/// sidecar.log, the file a bug report attaches.
async fn refused(app: &AppHandle, what: &str, resp: reqwest::Response) -> TaError {
    let status = resp.status();
    let body = resp.text().await.unwrap_or_default();
    let start: String =
        body.chars().take(500).map(|c| if c.is_control() { ' ' } else { c }).collect();
    let line = format!("[tinkeratlas] {what} refused: HTTP {status}: {start}");
    match app.try_state::<crate::sidecar::Sidecar>() {
        Some(sidecar) => sidecar.log_line(&line),
        None => println!("{line}"),
    }
    rejection(status, &body)
}

/// 3 to 200 characters, counted as both checks on the server count them: the
/// publish route in UTF-16 units, the models_3d CHECK in code points. Bytes are
/// neither, and refused an 80-character Japanese title.
fn title_length_ok(title: &str) -> bool {
    title.chars().count() >= 3 && title.encode_utf16().count() <= 200
}

/// A pasted token must be a single printable ASCII word (the real ones are
/// `ta_scad_` + hex). Trims whitespace; rejects anything with spaces or
/// control chars so a garbled paste fails here, not as a confusing 401.
fn sanitize_token(raw: &str) -> Option<String> {
    let t = raw.trim();
    if t.is_empty() || t.len() > 200 {
        return None;
    }
    if !t.chars().all(|c| c.is_ascii_graphic()) {
        return None;
    }
    Some(t.to_string())
}

/// URLs we return to the webview (and later hand to the system browser) must
/// point back at the TinkerAtlas base — never anywhere a compromised response
/// could redirect the user.
fn valid_ta_url(url: &str) -> bool {
    url.starts_with(&format!("{BASE}/")) || url == BASE
}

// --- commands --------------------------------------------------------------------

/// Cached identity from disk — NO network, so startup stays offline-safe.
#[tauri::command]
pub fn ta_account(app: AppHandle) -> TResult<Option<TaUser>> {
    Ok(read_account(&app)?.map(|a| a.user))
}

/// Validate a pasted desktop token against /api/desktop/me and persist it.
#[tauri::command]
pub async fn ta_sign_in(app: AppHandle, token: String) -> TResult<TaUser> {
    let token = sanitize_token(&token)
        .ok_or_else(|| TaError::new(TaErrCode::Unauthorized, "that doesn't look like a token"))?;
    validate_and_store(&app, token).await
}

/// Validate a token against /api/desktop/me and persist it on success —
/// shared by the paste flow (ta_sign_in) and the browser flow.
async fn validate_and_store(app: &AppHandle, token: String) -> TResult<TaUser> {
    let client = http(Duration::from_secs(10))?;
    let resp = client
        .get(format!("{BASE}/api/desktop/me"))
        .bearer_auth(&token)
        .send()
        .await
        .map_err(send_failed)?;
    let status = resp.status();
    if status == reqwest::StatusCode::UNAUTHORIZED || status == reqwest::StatusCode::FORBIDDEN {
        return Err(TaError::new(TaErrCode::Unauthorized, "token was not accepted"));
    }
    if !status.is_success() {
        return Err(refused(app, "sign-in", resp).await);
    }
    #[derive(Deserialize)]
    struct MeResponse {
        user: TaUser,
    }
    let me: MeResponse = resp
        .json()
        .await
        .map_err(|e| TaError::new(TaErrCode::Protocol, e.to_string()))?;
    write_account(app, &Account { token, user: me.user.clone() })?;
    Ok(me.user)
}

// --- browser sign-in (RFC 8252-style loopback flow) -----------------------------
// The app listens once on 127.0.0.1:<ephemeral>, opens the system browser at
// {BASE}/sindricad/authorize?port=…&state=…, and the site (after its normal
// login/signup) redirects back to the loopback with a freshly minted desktop
// token. The state nonce ties the callback to THIS attempt, so nothing else on
// the machine can inject a token. The user never sees the token.

const BROWSER_SIGNIN_TIMEOUT: Duration = Duration::from_secs(300);

fn random_state() -> TResult<String> {
    let mut bytes = [0u8; 16];
    getrandom::getrandom(&mut bytes)
        .map_err(|e| TaError::new(TaErrCode::Config, e.to_string()))?;
    Ok(bytes.iter().map(|b| format!("{b:02x}")).collect())
}

/// Minimal percent-encoding for a URL that rides inside a `returnUrl=` query
/// value (only the characters that would break out of the value).
fn encode_query_value(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for c in s.chars() {
        match c {
            '?' => out.push_str("%3F"),
            '&' => out.push_str("%26"),
            '=' => out.push_str("%3D"),
            '#' => out.push_str("%23"),
            '+' => out.push_str("%2B"),
            ' ' => out.push_str("%20"),
            _ => out.push(c),
        }
    }
    out
}

/// Parse `token` and `state` out of a callback request line like
/// `GET /callback?token=…&state=… HTTP/1.1`. Returns None for other paths.
fn parse_callback(request_line: &str) -> Option<(String, String)> {
    let path = request_line.strip_prefix("GET ")?.split(' ').next()?;
    let query = path.strip_prefix("/callback?")?;
    let mut token = None;
    let mut state = None;
    for pair in query.split('&') {
        let (k, v) = pair.split_once('=')?;
        match k {
            "token" => token = Some(v.to_string()),
            "state" => state = Some(v.to_string()),
            _ => {}
        }
    }
    Some((token?, state?))
}

async fn respond(sock: &mut tokio::net::TcpStream, status: &str, body: &str) {
    use tokio::io::AsyncWriteExt;
    let resp = format!(
        "HTTP/1.1 {status}\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    let _ = sock.write_all(resp.as_bytes()).await;
    let _ = sock.shutdown().await;
}

const CALLBACK_OK_HTML: &str = "<!doctype html><html><head><meta charset=\"utf-8\"><title>SindriCAD</title></head>\
<body style=\"background:#16181d;color:#e6e8ec;font-family:system-ui,sans-serif;display:flex;align-items:center;justify-content:center;height:100vh;margin:0\">\
<div style=\"text-align:center\"><h2>You&rsquo;re signed in</h2><p style=\"color:#9aa3af\">Close this tab and return to SindriCAD.</p></div></body></html>";

/// Sign in (or register, with `signup: true`) through the system browser.
/// Resolves once the user authorizes on tinkeratlas.com and the loopback
/// callback delivers the token — or errors after a 5 minute timeout.
#[tauri::command]
pub async fn ta_browser_sign_in(app: AppHandle, signup: bool) -> TResult<TaUser> {
    use tauri_plugin_opener::OpenerExt;
    use tokio::io::AsyncReadExt;

    let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
        .await
        .map_err(|e| TaError::new(TaErrCode::Config, e.to_string()))?;
    let port = listener
        .local_addr()
        .map_err(|e| TaError::new(TaErrCode::Config, e.to_string()))?
        .port();
    let state = random_state()?;

    let authorize = format!("/sindricad/authorize?port={port}&state={state}");
    let url = if signup {
        format!("{BASE}/signup?returnUrl={}", encode_query_value(&authorize))
    } else {
        format!("{BASE}{authorize}")
    };
    app.opener()
        .open_url(&url, None::<&str>)
        .map_err(|e| TaError::new(TaErrCode::Config, format!("couldn't open the browser: {e}")))?;

    let deadline = tokio::time::Instant::now() + BROWSER_SIGNIN_TIMEOUT;
    let token = loop {
        let remaining = deadline
            .checked_duration_since(tokio::time::Instant::now())
            .ok_or_else(|| TaError::new(TaErrCode::TimedOut, "sign-in timed out"))?;
        let (mut sock, _) = tokio::time::timeout(remaining, listener.accept())
            .await
            .map_err(|_| TaError::new(TaErrCode::TimedOut, "sign-in timed out"))?
            .map_err(|e| TaError::new(TaErrCode::Config, e.to_string()))?;

        let mut buf = [0u8; 4096];
        let n = match tokio::time::timeout(Duration::from_secs(5), sock.read(&mut buf)).await {
            Ok(Ok(n)) if n > 0 => n,
            _ => continue,
        };
        let request = String::from_utf8_lossy(&buf[..n]);
        let Some(line) = request.lines().next() else { continue };

        match parse_callback(line) {
            Some((token, cb_state)) if cb_state == state && !token.is_empty() => {
                respond(&mut sock, "200 OK", CALLBACK_OK_HTML).await;
                break token;
            }
            Some(_) => {
                // wrong/missing state: NOT our sign-in attempt — refuse and keep waiting
                respond(&mut sock, "400 Bad Request", "invalid sign-in callback").await;
            }
            None => {
                // favicon and friends
                respond(&mut sock, "404 Not Found", "").await;
            }
        }
    };

    validate_and_store(&app, token).await
}

/// Forget the stored token + identity. Missing file is fine (already signed out).
#[tauri::command]
pub fn ta_sign_out(app: AppHandle) -> TResult<()> {
    let path = account_path(&app)?;
    match std::fs::remove_file(&path) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(TaError::new(TaErrCode::Config, e.to_string())),
    }
}

/// Is tinkeratlas.com reachable? Drives the welcome screen's iframe-vs-fallback
/// decision (a cross-origin iframe never reports its own load failure).
#[tauri::command]
pub async fn ta_ping() -> bool {
    let Ok(client) = http(Duration::from_secs(3)) else { return false };
    match client.get(format!("{BASE}/sindricad/welcome")).send().await {
        Ok(resp) => resp.status().is_success(),
        Err(_) => false,
    }
}

/// Staging path `app_data_dir()/publish/<name>.<ext>` for the sidecar to write
/// the export into. Same sanitization as slicer.rs `print_staging_path`; the
/// separate dir is what `ta_publish` enforces containment against.
#[tauri::command]
pub fn ta_staging_path(app: AppHandle, name: String, ext: String) -> TResult<String> {
    let dir = publish_dir(&app)?;
    let safe: String = name
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || c == '-' || c == '_' { c } else { '_' })
        .take(80)
        .collect();
    let stem = if safe.is_empty() { "design".to_string() } else { safe };
    let ext: String = ext.chars().filter(|c| c.is_ascii_alphanumeric()).take(8).collect();
    let ext = if ext.is_empty() { "3mf".into() } else { ext };
    Ok(dir.join(format!("{stem}.{ext}")).to_string_lossy().into_owned())
}

fn publish_dir(app: &AppHandle) -> TResult<PathBuf> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| TaError::new(TaErrCode::Config, e.to_string()))?
        .join("publish");
    std::fs::create_dir_all(&dir).map_err(|e| TaError::new(TaErrCode::Config, e.to_string()))?;
    Ok(dir)
}

fn model_mime(ext: &str) -> &'static str {
    match ext {
        "3mf" => "model/3mf",
        "stl" => "model/stl",
        "step" | "stp" => "application/step",
        _ => "application/octet-stream",
    }
}

#[derive(Serialize, Clone, Debug)]
pub struct TaPublishResult {
    pub url: String,
}

#[derive(Serialize, Clone)]
struct PublishProgress {
    stage: &'static str,
}

/// Upload a staged export + cover screenshot as a 3D model on TinkerAtlas.
/// `model_path` must be a file `ta_staging_path` produced — enforced by
/// canonicalized containment in the publish dir, so even a compromised webview
/// can't use this command to exfiltrate arbitrary files.
#[tauri::command]
pub async fn ta_publish(
    app: AppHandle,
    title: String,
    description: String,
    publish: bool,
    model_path: String,
    cover_png_base64: String,
) -> TResult<TaPublishResult> {
    let account = read_account(&app)?
        .ok_or_else(|| TaError::new(TaErrCode::Unauthorized, "not signed in to TinkerAtlas"))?;

    let title = title.trim().to_string();
    if !title_length_ok(&title) {
        return Err(TaError::new(TaErrCode::TitleLength, "title must be 3 to 200 characters"));
    }

    let dir = publish_dir(&app)?
        .canonicalize()
        .map_err(|e| TaError::new(TaErrCode::Config, e.to_string()))?;
    let path = Path::new(&model_path)
        .canonicalize()
        .map_err(|e| TaError::new(TaErrCode::Config, format!("staged model: {e}")))?;
    if !path.starts_with(&dir) {
        return Err(TaError::new(TaErrCode::Config, "model path is outside the staging dir"));
    }
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    let file_name = path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("design.3mf")
        .to_string();

    let bytes = tokio::fs::read(&path)
        .await
        .map_err(|e| TaError::new(TaErrCode::Config, e.to_string()))?;

    let _ = app.emit("ta:publish", PublishProgress { stage: "uploading" });

    let model_part = reqwest::multipart::Part::bytes(bytes)
        .file_name(file_name)
        .mime_str(model_mime(&ext))
        .map_err(|e| TaError::new(TaErrCode::Protocol, e.to_string()))?;
    let mut form = reqwest::multipart::Form::new()
        .text("title", title)
        .text("description", description)
        .text("publish", if publish { "true" } else { "false" })
        .part("model", model_part);

    if !cover_png_base64.is_empty() {
        use base64::Engine;
        let cover = base64::engine::general_purpose::STANDARD
            .decode(cover_png_base64.as_bytes())
            .map_err(|e| TaError::new(TaErrCode::Config, format!("cover image: {e}")))?;
        let cover_part = reqwest::multipart::Part::bytes(cover)
            .file_name("cover.png")
            .mime_str("image/png")
            .map_err(|e| TaError::new(TaErrCode::Protocol, e.to_string()))?;
        form = form.part("cover", cover_part);
    }

    // uploads can be tens of MB — give them a generous timeout of their own.
    let client = http(Duration::from_secs(180))?;
    let resp = client
        .post(format!("{BASE}/api/desktop/publish"))
        .bearer_auth(&account.token)
        .multipart(form)
        .send()
        .await
        .map_err(send_failed)?;

    let status = resp.status();
    if status == reqwest::StatusCode::UNAUTHORIZED || status == reqwest::StatusCode::FORBIDDEN {
        // token was revoked server-side; keep the file so the UI can offer re-sign-in.
        return Err(TaError::new(TaErrCode::Unauthorized, "sign-in expired or was revoked"));
    }
    if !status.is_success() {
        return Err(refused(&app, "publish", resp).await);
    }

    #[derive(Deserialize)]
    struct PublishResponse {
        url: String,
    }
    let out: PublishResponse = resp
        .json()
        .await
        .map_err(|e| TaError::new(TaErrCode::Protocol, e.to_string()))?;
    if !valid_ta_url(&out.url) {
        return Err(TaError::new(TaErrCode::Protocol, "unexpected result URL"));
    }

    let _ = app.emit("ta:publish", PublishProgress { stage: "done" });
    Ok(TaPublishResult { url: out.url })
}

/// Fetch the signed-in user's avatar and return it as a data: URL. The webview's
/// CSP img-src deliberately excludes tinkeratlas.com, but allows data: — so the
/// image rides through here instead of loosening the CSP.
#[tauri::command]
pub async fn ta_avatar(app: AppHandle) -> TResult<Option<String>> {
    let Some(account) = read_account(&app)? else { return Ok(None) };
    let url = account.user.avatar_url;
    if url.is_empty() {
        return Ok(None);
    }
    if !avatar_url_allowed(&url) {
        return Ok(None);
    }
    let client = http(Duration::from_secs(10))?;
    let resp = match client.get(&url).send().await {
        Ok(r) if r.status().is_success() => r,
        _ => return Ok(None), // avatar is decorative — never fail the caller over it
    };
    let mime = resp
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("image/png")
        .split(';')
        .next()
        .unwrap_or("image/png")
        .to_string();
    if !mime.starts_with("image/") {
        return Ok(None);
    }
    let bytes = match resp.bytes().await {
        Ok(b) if b.len() <= 1_000_000 => b,
        _ => return Ok(None),
    };
    use base64::Engine;
    let b64 = base64::engine::general_purpose::STANDARD.encode(&bytes);
    Ok(Some(format!("data:{mime};base64,{b64}")))
}

/// Avatars live on tinkeratlas.com or its storage subdomains (api.tinkeratlas.com).
/// The URL comes from the (trusted) server response we persisted, but keeping the
/// fetch pinned to the platform's hosts costs nothing and closes an SSRF channel
/// if the stored file is ever tampered with.
fn avatar_url_allowed(url: &str) -> bool {
    if url.starts_with(&format!("{BASE}/")) {
        return true;
    }
    let Ok(parsed) = reqwest::Url::parse(url) else { return false };
    parsed.scheme() == "https"
        && parsed
            .host_str()
            .map(|h| h == "tinkeratlas.com" || h.ends_with(".tinkeratlas.com"))
            .unwrap_or(false)
}

// --- funding goal -------------------------------------------------------------------
//
// The shared TinkerAtlas monthly running-costs goal (servers and dev tools for
// SindriCAD, BrokkrSculpt and TinkerAtlas), shown as a status-bar pill and a
// welcome-screen card. A public endpoint: the request carries no token, no
// device id and no User-Agent beyond reqwest's (it sends none by default).
// Only the four numbers the UI draws come back; the server's English
// `status_message` is deliberately dropped, the UI words its own line.

/// Anything above this is not a monthly running-costs figure; it is a broken or
/// hostile response, and drawing it would only look like garbage.
const MAX_FUNDING_AMOUNT: f64 = 10_000_000.0;
const MAX_FUNDING_BODY_BYTES: usize = 256 * 1024;

#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct FundingGoal {
    pub goal: f64,
    pub current: f64,
    pub percentage: f64,
    pub reset_day: u8,
}

/// Validate the endpoint's JSON. None for anything the UI should not draw: a
/// `success` other than true, a missing or non-numeric field, a non-positive
/// goal, a negative or absurd amount, a reset day outside 1..=31. The server's
/// percentage is kept when it is a finite number (clamped to 0..=100, so the
/// pill agrees with the website), else derived; it is held at 99 while the goal
/// is not met so a 99.6% month never reads as "100%".
fn parse_funding(body: &serde_json::Value) -> Option<FundingGoal> {
    if !body.get("success")?.as_bool()? {
        return None;
    }
    let data = body.get("data")?;
    let amount = |key: &str| {
        let v = data.get(key)?.as_f64()?;
        (v.is_finite() && (0.0..=MAX_FUNDING_AMOUNT).contains(&v)).then_some(v)
    };
    let goal = amount("goal_amount")?;
    let current = amount("current_amount")?;
    if goal <= 0.0 {
        return None;
    }
    let reset_day = data.get("reset_day")?.as_u64()?;
    if !(1..=31).contains(&reset_day) {
        return None;
    }
    let percentage = match data.get("percentage").and_then(|v| v.as_f64()) {
        Some(p) if p.is_finite() => p.clamp(0.0, 100.0).round(),
        _ => (current / goal * 100.0).clamp(0.0, 100.0).round(),
    };
    let percentage = if current < goal { percentage.min(99.0) } else { 100.0 };
    Some(FundingGoal { goal, current, percentage, reset_day: reset_day as u8 })
}

/// The current monthly goal, or None when it can't be had (offline, a non-2xx,
/// an oversized or malformed body). Never an error: the UI keeps its cached
/// value or hides itself, and a toast about a funding bar would be nagging.
#[tauri::command]
pub async fn ta_funding_goal() -> Option<FundingGoal> {
    let client = http(Duration::from_secs(10)).ok()?;
    let resp = client.get(format!("{BASE}/api/support/current-goal")).send().await.ok()?;
    if !resp.status().is_success() {
        return None;
    }
    if resp.content_length().is_some_and(|n| n > MAX_FUNDING_BODY_BYTES as u64) {
        return None;
    }
    let bytes = resp.bytes().await.ok()?;
    if bytes.len() > MAX_FUNDING_BODY_BYTES {
        return None;
    }
    parse_funding(&serde_json::from_slice(&bytes).ok()?)
}

// --- bug reports ------------------------------------------------------------------
//
// In-app bug reporter: assembles a scrubbed diagnostic payload (description,
// breadcrumbs, sidecar-log tail, optional document) and POSTs it to the
// TinkerAtlas ingest endpoint. Works signed OUT (anonymous report, no bearer)
// — the primary use case is "the app is broken", possibly before first
// sign-in. Redaction happens HERE, natively, before anything leaves the
// machine; the server re-scrubs as defense in depth but must never be the
// only line.

const LOG_TAIL_BYTES: usize = 100_000;
const MAX_DOCUMENT_BYTES: usize = 1_500_000;

/// Redact the username segment of OS user directories, generically: any
/// `Users/<name>` or `home/<name>` directory, case-insensitive, with either
/// separator (drive, UNC, `/home`, macOS `/Users`). Pattern-based rather than
/// resolving THIS machine's home dir, so paths embedded from other
/// machines/users (in logs or pasted text) scrub too. A RUN of separators
/// counts as one, because escaped text doubles them: Rust's `{:?}` and
/// Python's `repr` both write `C:\\Users\\name`, and old logs on users' disks
/// are in that shape. `media` covers removable drives (`/media/<name>`,
/// udisks2's `/run/media/<name>`), and a JSON `\uXXXX` escape inside a name
/// is part of the name: the sidecar's `err:` lines are `json.dumps` text,
/// which writes every non-ASCII letter that way.
fn redact_user_paths(s: &str) -> String {
    // A Windows profile folder may hold spaces ("John Smith"), so the name
    // runs to the next separator, quote or line end, not the next space.
    // Past this length that span is more likely prose after the path, and
    // the name is cut at whitespace instead.
    const MAX_NAME_BYTES: usize = 64;
    fn is_sep(b: u8) -> bool {
        b == b'\\' || b == b'/'
    }
    /// 6 when `b` starts with a JSON `\uXXXX` escape, else 0.
    fn unicode_escape_len(b: &[u8]) -> usize {
        let escape = b.len() >= 6
            && b[0] == b'\\'
            && b[1] == b'u'
            && b[2..6].iter().all(u8::is_ascii_hexdigit);
        if escape { 6 } else { 0 }
    }
    fn name_len(rest: &str) -> usize {
        let mut chars = rest.char_indices();
        let end = loop {
            let Some((i, c)) = chars.next() else { break rest.len() };
            if unicode_escape_len(&rest.as_bytes()[i..]) > 0 {
                chars.nth(4); // the escape's `u` and four hex digits
                continue;
            }
            if c == '\\' || c == '/' || c == '"' || c == '\'' || c.is_control() {
                break i;
            }
        };
        if end <= MAX_NAME_BYTES {
            return end;
        }
        rest.find(char::is_whitespace).map_or(end, |ws| ws.min(end))
    }

    // Matching is on bytes against ASCII patterns: an ASCII byte never occurs
    // inside a multi-byte UTF-8 character, so every offset found here is a
    // char boundary. (Offsets from `to_lowercase()` are NOT: 'İ' grows from
    // 2 bytes to 3, which panicked or silently skipped the name.)
    let bytes = s.as_bytes();
    let mut out = String::with_capacity(s.len());
    let mut copied = 0;
    let mut i = 0;
    while i < bytes.len() {
        let root_end = ["users", "home", "media"].iter().find_map(|root| {
            let end = i + 1 + root.len();
            let matched = is_sep(bytes[i])
                && end < bytes.len()
                && bytes[i + 1..end].eq_ignore_ascii_case(root.as_bytes())
                && is_sep(bytes[end]);
            matched.then_some(end)
        });
        let Some(mut name_start) = root_end else {
            i += 1;
            continue;
        };
        let run_start = name_start;
        while name_start < bytes.len() && is_sep(bytes[name_start]) {
            // A `\uXXXX` right after the root's own separator, or after whole
            // escaped `\\` pairs, is the name's first letter, not a separator.
            // Inside a pair (`\\u1234`) it is a login that looks like one.
            let backslashes = bytes[run_start..name_start].iter().filter(|&&b| b == b'\\').count();
            if name_start > run_start
                && backslashes % 2 == 0
                && unicode_escape_len(&bytes[name_start..]) > 0
            {
                break;
            }
            name_start += 1;
        }
        let len = name_len(&s[name_start..]);
        if len > 0 {
            out.push_str(&s[copied..name_start]);
            out.push_str("[REDACTED]");
            copied = name_start + len;
        }
        i = name_start + len;
    }
    out.push_str(&s[copied..]);
    out
}

/// FNV-1a 64-bit, hex — dedup fingerprint (collision-tolerant grouping key,
/// not a security hash; avoids a new crate for sha2).
fn fnv1a64_hex(s: &str) -> String {
    let mut h: u64 = 0xcbf29ce484222325;
    for b in s.as_bytes() {
        h ^= *b as u64;
        h = h.wrapping_mul(0x100000001b3);
    }
    format!("{h:016x}")
}

/// Which OS build this is, for reports where the distribution is the story.
///
/// A 0.1.111 report from a Linux user whose webview refused to compile the
/// constraint solver's WASM could not be diagnosed, because the only platform
/// facts collected were "linux" and "x86_64" — neither of which says which
/// WebKitGTK is installed. Paired with `tauri::webview_version()`, this is the
/// difference between "some Linux" and an answerable question.
///
/// Linux reads /etc/os-release rather than shelling out. Windows and macOS
/// return empty for now: there is no std API for it and spawning a process
/// during a bug report is not worth it, and on both of those the webview
/// version is the more useful number anyway.
fn os_version() -> String {
    #[cfg(target_os = "linux")]
    {
        if let Ok(text) = std::fs::read_to_string("/etc/os-release") {
            for line in text.lines() {
                if let Some(v) = line.strip_prefix("PRETTY_NAME=") {
                    return v.trim().trim_matches('"').to_string();
                }
            }
        }
    }
    String::new()
}

/// last `max` bytes of the sidecar log, lossily decoded (never fails the
/// report over a missing/unreadable log — the report IS the diagnostic path).
fn read_log_tail(app: &AppHandle, max: usize) -> Option<String> {
    read_log_tail_at(&app.path().app_data_dir().ok()?.join("sidecar.log"), max)
}

/// The tail starts on a whole line: a cut mid-line can begin past a path's
/// `Users\` anchor, and the redactor would then send the rest of the name.
fn read_log_tail_at(path: &std::path::Path, max: usize) -> Option<String> {
    let bytes = std::fs::read(path).ok()?;
    let mut start = bytes.len().saturating_sub(max);
    if start > 0 && bytes[start - 1] != b'\n' {
        if let Some(nl) = bytes[start..].iter().position(|&b| b == b'\n') {
            start += nl + 1;
        }
    }
    Some(String::from_utf8_lossy(&bytes[start..]).into_owned())
}

#[derive(Serialize, Clone, Debug)]
pub struct BugReportResult {
    pub bug_id: Option<String>,
    pub deduplicated: bool,
}

/// The server keeps the LAST 20 breadcrumbs and the first 300 characters of
/// each (MAX_BREADCRUMBS, MAX_BREADCRUMB_LEN in TinkerAtlas'
/// app/api/desktop/bug-report/route.ts), and silently drops the rest.
const MAX_CRUMBS: usize = 20;
const MAX_CRUMB_LEN: usize = 300;
/// How much of the ordinary trail the facts can never displace.
const MIN_TAIL_CRUMBS: usize = 10;
const MAX_STICKY_CRUMBS: usize = 24;
const FACT_SEPARATOR: &str = " | ";
/// How `src/main.ts` starts each line of the HID interface list. The list is
/// long and does not pack, so it is the first of the facts to be cut.
const HID_LIST_PREFIX: &str = "[spacemouse]   ";

/// A version the server's scrub leaves alone. It takes ten or more digits
/// joined by dots for a phone number, which is every WebView2 version
/// ("131.0.2903.112") and some Linux ones ("41.20241112.0"). Those get
/// underscores for dots.
fn phone_proof(version: &str) -> String {
    if version.chars().filter(char::is_ascii_digit).count() < 10 {
        return version.to_string();
    }
    version.replace('.', "_")
}

/// True iff a crumb carries `crumb()`'s "HH:MM:SS " prefix.
fn is_timestamped(s: &str) -> bool {
    let b = s.as_bytes();
    b.len() >= 9
        && b[0].is_ascii_digit()
        && b[1].is_ascii_digit()
        && b[2] == b':'
        && b[3].is_ascii_digit()
        && b[4].is_ascii_digit()
        && b[5] == b':'
        && b[6].is_ascii_digit()
        && b[7].is_ascii_digit()
        && b[8] == b' '
}

/// Trim the trail to what the server stores: the "sticky" facts first, several
/// to a line, then as many of the LATEST ordinary crumbs as still fit. The HID
/// list goes last among the facts, so that on a machine with many interfaces it
/// is cut before a late fact such as a lost 3D context.
///
/// Sending every fact plus 20 crumbs looked generous and delivered nothing: the
/// server keeps the last 20 of the list, so a session with a full trail arrived
/// without one fact (no GPU, no mesh size, no locale). Every report read from
/// 0.1.317 and 0.1.332 was in that state.
///
/// CONTRACT with `src/diagnostics/breadcrumbs.ts`: `crumb()` always prefixes
/// "HH:MM:SS ", `stickyFact()` never does. That timestamp is the discriminator,
/// so keep the two in step: a sticky fact that gained a timestamp would
/// silently become droppable again.
fn trim_breadcrumbs(crumbs: &[String]) -> Vec<String> {
    let (rest, sticky): (Vec<&String>, Vec<&String>) =
        crumbs.iter().partition(|b| is_timestamped(b));
    let (hid_list, facts): (Vec<&String>, Vec<&String>) =
        sticky.into_iter().partition(|b| b.starts_with(HID_LIST_PREFIX));
    let width = |s: &str| s.encode_utf16().count();
    let mut lines: Vec<String> = Vec::new();
    for fact in facts.into_iter().chain(hid_list).take(MAX_STICKY_CRUMBS) {
        match lines.last_mut() {
            Some(line) if width(line) + FACT_SEPARATOR.len() + width(fact) <= MAX_CRUMB_LEN => {
                line.push_str(FACT_SEPARATOR);
                line.push_str(fact);
            }
            _ => lines.push(fact.clone()),
        }
    }
    lines.truncate(MAX_CRUMBS - rest.len().min(MIN_TAIL_CRUMBS));
    let tail = rest.len().min(MAX_CRUMBS - lines.len());
    lines.extend(rest[rest.len() - tail..].iter().map(|c| c.to_string()));
    lines
}

/// The shell's own facts, ahead of the frontend's trail: on Linux the `[gpu]`
/// lines from webkit.rs (which variables were set and by whom, the WebKitGTK
/// version, the hardware-acceleration policy read back). They carry no
/// timestamp, so `trim_breadcrumbs` keeps them as sticky facts, and they go
/// through the same path redaction as every other crumb.
fn with_shell_facts(facts: Vec<String>, breadcrumbs: Vec<String>) -> Vec<String> {
    facts.into_iter().chain(breadcrumbs).collect()
}

#[cfg_attr(not(target_os = "linux"), allow(unused_variables))]
fn shell_facts(app: &AppHandle) -> Vec<String> {
    #[cfg(target_os = "linux")]
    if let Some(facts) = app.try_state::<crate::webkit::GpuFacts>() {
        if let Ok(lines) = facts.0.lock() {
            return lines.clone();
        }
    }
    Vec::new()
}

/// Keys whose string values in a document are paths on the user's disk: an
/// import's dialog path and an image texture's file. Nothing reads either
/// from a report. Body names, titles and sketch text are the user's own words
/// and are sent as written.
const DOCUMENT_PATH_KEYS: [&str; 2] = ["source", "imagePath"];

/// Redact the path fields of a parsed document. Working on decoded strings
/// rather than the JSON text keeps the result valid JSON by construction.
fn redact_document_paths(v: &mut serde_json::Value) {
    use serde_json::Value;
    match v {
        Value::Array(items) => items.iter_mut().for_each(redact_document_paths),
        Value::Object(fields) => {
            for (key, child) in fields.iter_mut() {
                match child {
                    Value::String(s) if DOCUMENT_PATH_KEYS.contains(&key.as_str()) => {
                        *s = redact_user_paths(s);
                    }
                    _ => redact_document_paths(child),
                }
            }
        }
        _ => {}
    }
}

/// The exact JSON the bug report POSTs, with every user-supplied part
/// scrubbed. Pure (no AppHandle, no platform calls) so a test can assert on
/// the whole wire body rather than on the redactor alone.
#[allow(clippy::too_many_arguments)]
fn build_report_body(
    description: &str,
    app_version: &str,
    os_version: &str,
    webview_version: &str,
    sidecar_connected: bool,
    log_tail: Option<String>,
    breadcrumbs: &[String],
    document_json: Option<&str>,
    locale: Option<&str>,
    category: Option<&str>,
) -> TResult<serde_json::Value> {
    let clean_description = redact_user_paths(description);
    let first_line = clean_description.lines().next().unwrap_or("bug report");
    let title: String = first_line.chars().take(120).collect();
    let fingerprint = fnv1a64_hex(&format!("{app_version}|{first_line}"));

    let log_tail = log_tail.map(|t| redact_user_paths(&t));
    let locale = locale.map(|l| l.chars().take(16).collect::<String>());
    let category = category.map(|c| c.chars().take(16).collect::<String>());
    // The server stores none of these four fields, so they also ride as the
    // first fact of the trail, which it does store. `os_version` is empty outside
    // Linux, and the line then has no "os".
    let (os_shown, webview_shown) = (phone_proof(os_version), phone_proof(webview_version));
    let about = [
        ("category", category.as_deref()),
        ("locale", locale.as_deref()),
        ("os", Some(os_shown.as_str())),
        ("webview", Some(webview_shown.as_str())),
    ]
    .iter()
    .filter_map(|(name, v)| v.filter(|v| !v.is_empty()).map(|v| format!("{name}: {v}")))
    .collect::<Vec<_>>()
    .join(", ");
    let about = (!about.is_empty()).then(|| format!("[report] {about}"));
    // Redacted one by one BEFORE they are joined: a path at the end of one fact
    // must not take the start of the next with it.
    let breadcrumbs: Vec<String> =
        about.iter().chain(breadcrumbs).map(|b| redact_user_paths(b)).collect();
    let breadcrumbs = trim_breadcrumbs(&breadcrumbs);

    let document_value: Option<serde_json::Value> = match document_json {
        Some(s) if s.len() > MAX_DOCUMENT_BYTES => {
            return Err(TaError::new(
                TaErrCode::DocumentTooLarge,
                "document too large to attach",
            ));
        }
        Some(s) => {
            let mut doc = serde_json::from_str(s).map_err(|e| {
                TaError::new(TaErrCode::Config, format!("document isn't valid JSON: {e}"))
            })?;
            redact_document_paths(&mut doc);
            Some(doc)
        }
        None => None,
    };

    Ok(serde_json::json!({
        "title": title,
        "description": clean_description,
        "app_version": app_version,
        "os": std::env::consts::OS,
        "os_version": os_version,
        "webview_version": webview_version,
        "arch": std::env::consts::ARCH,
        "sidecar_connected": sidecar_connected,
        "log_tail": log_tail,
        "breadcrumbs": breadcrumbs,
        "fingerprint": fingerprint,
        "document_json": document_value,
        "locale": locale,
        "category": category,
    }))
}

#[tauri::command]
pub async fn ta_bug_report(
    app: AppHandle,
    description: String,
    app_version: String,
    sidecar_connected: bool,
    include_log: bool,
    breadcrumbs: Vec<String>,
    document_json: Option<String>,
    // Both optional so an older webview build keeps working against this shell.
    // `locale` is the UI language the report was filed from (the breadcrumbs
    // and log stay English regardless); `category` is "bug", "translation" or
    // "other" from the reporter's picker.
    locale: Option<String>,
    category: Option<String>,
) -> TResult<BugReportResult> {
    let description = description.trim().to_string();
    if description.is_empty() {
        return Err(TaError::new(TaErrCode::Config, "describe the problem first"));
    }
    // signed-out is fine — report goes anonymous
    let account = read_account(&app).unwrap_or(None);

    let log_tail = if include_log { read_log_tail(&app, LOG_TAIL_BYTES) } else { None };
    let breadcrumbs = with_shell_facts(shell_facts(&app), breadcrumbs);
    let body = build_report_body(
        &description,
        &app_version,
        &os_version(),
        &tauri::webview_version().unwrap_or_default(),
        sidecar_connected,
        log_tail,
        &breadcrumbs,
        document_json.as_deref(),
        locale.as_deref(),
        category.as_deref(),
    )?;

    let client = http(Duration::from_secs(30))?;
    let mut req = client.post(format!("{BASE}/api/desktop/bug-report")).json(&body);
    if let Some(acct) = &account {
        req = req.bearer_auth(&acct.token);
    }
    let resp = req
        .send()
        .await
        .map_err(send_failed)?;
    if !resp.status().is_success() {
        let too_large = resp.status() == reqwest::StatusCode::PAYLOAD_TOO_LARGE;
        let err = refused(&app, "bug report", resp).await;
        // the document is the one part of a report that can be this big
        return Err(if too_large && document_json.is_some() {
            TaError::new(TaErrCode::DocumentTooLarge, err.message)
        } else {
            err
        });
    }
    let v: serde_json::Value = resp
        .json()
        .await
        .map_err(|e| TaError::new(TaErrCode::Protocol, e.to_string()))?;
    Ok(BugReportResult {
        bug_id: v.get("bug_id").and_then(|x| x.as_str()).map(String::from),
        deduplicated: v.get("deduplicated").and_then(|x| x.as_bool()).unwrap_or(false),
    })
}

// --- tests -----------------------------------------------------------------------

#[cfg(test)]
mod tests {

    // The HID inventory is captured once at startup and PREPENDED as a sticky
    // fact; a plain tail-truncation dropped it in exactly the busy sessions
    // worth reporting. Pin that it survives.
    #[test]
    fn sticky_breadcrumbs_survive_a_busy_session() {
        let mut crumbs = vec![
            "[spacemouse] picked nothing - of 26 HID interfaces:".to_string(),
            "[spacemouse]   046d:c626 usage 1/8".to_string(),
        ];
        for i in 0..60 {
            crumbs.push(format!("12:34:56 [info] noise {i}"));
        }
        let out = trim_breadcrumbs(&crumbs);
        assert!(out[0].starts_with("[spacemouse] picked nothing"), "sticky facts must lead: {out:?}");
        assert!(out[0].contains("046d:c626"), "facts share a line: {out:?}");
        // ...and the rest is the most RECENT of the ordinary trail.
        assert!(out.last().unwrap().contains("noise 59"));
        assert!(!out.iter().any(|c| c.contains("noise 40")));
        assert_eq!(out.len(), MAX_CRUMBS);
    }

    /// What the server stores of the list it is sent: `.slice(-20)`, then the
    /// first 300 characters of each.
    fn stored_by_server(sent: &[String]) -> Vec<String> {
        sent[sent.len().saturating_sub(20)..].iter().map(|c| c.chars().take(300).collect()).collect()
    }

    // Field reports from 0.1.317 and 0.1.332 held 20 timestamped crumbs and not
    // one fact: 20 + facts were sent and the server kept the last 20.
    #[test]
    fn what_the_server_stores_still_has_the_facts() {
        let mut crumbs: Vec<String> = (0..9).map(|i| format!("[fact{i}] {}", "x".repeat(70))).collect();
        crumbs.extend((0..20).map(|i| format!("12:34:56 [info] noise {i}")));
        let body = build_report_body(
            "slow", "0.1.334", "CachyOS", "2.52.6", true, None, &crumbs, None, Some("de"), Some("other"),
        )
        .expect("the report builds");
        let sent: Vec<String> = serde_json::from_value(body["breadcrumbs"].clone()).unwrap();
        let stored = stored_by_server(&sent);
        assert!(
            stored[0].starts_with("[report] category: other, locale: de, os: CachyOS, webview: 2.52.6"),
            "{stored:?}"
        );
        for i in 0..9 {
            let fact = format!("[fact{i}] {}", "x".repeat(70));
            assert!(stored.iter().any(|c| c.contains(&fact)), "fact {i} lost: {stored:?}");
        }
        assert!(stored.last().unwrap().ends_with("noise 19"));
        assert_eq!(body["category"], "other");
        assert_eq!(body["locale"], "de");
    }

    #[test]
    fn long_facts_cannot_push_out_the_trail() {
        let mut crumbs: Vec<String> = (0..24).map(|i| format!("[fact{i}] {}", "x".repeat(280))).collect();
        crumbs.extend((0..20).map(|i| format!("12:34:56 [info] noise {i}")));
        let out = trim_breadcrumbs(&crumbs);
        assert_eq!(out.len(), MAX_CRUMBS);
        assert_eq!(out.iter().filter(|c| is_timestamped(c)).count(), MIN_TAIL_CRUMBS);
    }

    #[test]
    fn a_refusal_shows_the_servers_reason_and_never_its_raw_body() {
        use reqwest::StatusCode;
        let big = rejection(StatusCode::BAD_REQUEST, r#"{"error":"Model file exceeds maximum for stl (100MB)"}"#);
        assert_eq!((big.code, big.message.as_str()), (TaErrCode::Rejected, "Model file exceeds maximum for stl (100MB)"));
        let html = rejection(StatusCode::BAD_GATEWAY, "<html>\n<body>502 Bad Gateway</body></html>");
        assert_eq!((html.code, html.message.as_str()), (TaErrCode::Rejected, "HTTP 502"));
        let busy = rejection(StatusCode::TOO_MANY_REQUESTS, r#"{"error":"Too many bug reports."}"#);
        assert_eq!(busy.code, TaErrCode::RateLimited);
    }

    #[test]
    fn title_length_counts_characters_not_bytes() {
        assert!(title_length_ok(&"歯".repeat(80)), "240 bytes, 80 characters");
        assert!(!title_length_ok("歯車"), "6 bytes, 2 characters");
        assert!(title_length_ok("abc") && title_length_ok(&"a".repeat(200)));
        assert!(!title_length_ok(&"a".repeat(201)));
        // over the server's UTF-16 limit, under 200 code points
        assert!(!title_length_ok(&"🔧".repeat(101)));
    }

    #[test]
    fn an_oversized_document_has_its_own_code() {
        let doc = format!("\"{}\"", "a".repeat(MAX_DOCUMENT_BYTES));
        let err = build_report_body("crash", "0.1.334", "", "", true, None, &[], Some(&doc), None, None).unwrap_err();
        assert_eq!(err.code, TaErrCode::DocumentTooLarge);
    }

    // A server that accepts the connection and never answers, and a port nobody
    // listens on, are two different things to tell the user.
    #[test]
    fn a_timeout_is_not_reported_as_unreachable() {
        let silent = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let silent_port = silent.local_addr().unwrap().port();
        let closed_port = {
            let l = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
            l.local_addr().unwrap().port()
        };
        let ask = |port: u16| {
            tauri::async_runtime::block_on(async move {
                let client = http(Duration::from_millis(300)).unwrap();
                let sent = client.get(format!("http://127.0.0.1:{port}/")).send().await;
                send_failed(sent.expect_err("nothing answers")).code
            })
        };
        assert_eq!(ask(silent_port), TaErrCode::TimedOut);
        assert_eq!(ask(closed_port), TaErrCode::Unreachable);
    }

    // The connector's limit covers the TLS handshake too, so a listener that
    // never answers one stands in for a network that swallows the connection.
    #[test]
    fn a_connection_that_never_opens_is_unreachable_not_timed_out() {
        let silent = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let port = silent.local_addr().unwrap().port();
        let err = tauri::async_runtime::block_on(async move {
            let client = http(Duration::from_secs(1)).unwrap();
            client.get(format!("https://127.0.0.1:{port}/")).send().await.expect_err("no handshake")
        });
        assert!(err.is_timeout(), "{err:?}");
        assert_eq!(send_failed(err).code, TaErrCode::Unreachable);
    }

    #[test]
    fn long_versions_do_not_look_like_phone_numbers_to_the_server() {
        let first = |os: &str, webview: &str| {
            let body = build_report_body("crash", "0.1.334", os, webview, true, None, &[], None, None, None).unwrap();
            // the structured field keeps the real spelling
            assert_eq!(body["webview_version"], webview);
            body["breadcrumbs"][0].as_str().unwrap().to_string()
        };
        assert_eq!(first("", "131.0.2903.112"), "[report] webview: 131_0_2903_112");
        assert_eq!(
            first("Fedora Linux 41.20241112.0 (Silverblue)", "2.46.5"),
            "[report] os: Fedora Linux 41_20241112_0 (Silverblue), webview: 2.46.5"
        );
        assert_eq!(first("Ubuntu 24.04.1 LTS", "2.52.6"), "[report] os: Ubuntu 24.04.1 LTS, webview: 2.52.6");
    }

    #[test]
    fn a_long_hid_list_does_not_push_out_a_late_fact() {
        let mut crumbs: Vec<String> =
            (0..14).map(|i| format!("[gpu] fact {i} {}", "x".repeat(60))).collect();
        crumbs.push("[spacemouse] picked nothing — of 26 HID interfaces:".into());
        crumbs.extend((0..8).map(|i| format!("{HID_LIST_PREFIX}{i} {}", "h".repeat(150))));
        crumbs.push(format!("{HID_LIST_PREFIX}+2 more"));
        crumbs.push("[gpu] the 3D context was lost at least once".into());
        crumbs.extend((0..20).map(|i| format!("00:00:{i:02} [info] x")));
        let sent = trim_breadcrumbs(&crumbs);
        assert_eq!(sent.len(), MAX_CRUMBS);
        let all = sent.join("\n");
        assert!(all.contains("context was lost"), "{all}");
        assert!(all.contains("[gpu] fact 13") && all.contains("picked nothing"), "{all}");
        assert!(all.contains(&format!("{HID_LIST_PREFIX}0 ")), "the list still uses the room left: {all}");
        assert!(sent[MAX_CRUMBS - 1].starts_with("00:00:19"));
        // the prefix is main.ts's, and only works while the two agree
        assert!(include_str!("../../src/main.ts").contains(&format!("stickyFact(`{HID_LIST_PREFIX}${{")));
    }

    #[test]
    fn trim_keeps_plain_trails_unchanged_when_short() {
        let crumbs: Vec<String> = (0..5).map(|i| format!("00:00:0{i} [info] x")).collect();
        assert_eq!(trim_breadcrumbs(&crumbs), crumbs);
    }

    #[test]
    fn sticky_facts_are_themselves_bounded() {
        let crumbs: Vec<String> = (0..100).map(|i| format!("[sticky] fact {i}")).collect();
        let sent = trim_breadcrumbs(&crumbs).join(FACT_SEPARATOR);
        assert!(sent.contains("fact 23") && !sent.contains("fact 24"), "{sent}");
    }
    use super::*;

    #[test]
    fn user_path_redaction() {
        // Windows drive + the exact field-log shape
        assert_eq!(
            redact_user_paths(r"spawn: C:\Users\alice\AppData\Local\SindriCAD\python.exe"),
            r"spawn: C:\Users\[REDACTED]\AppData\Local\SindriCAD\python.exe"
        );
        // UNC form
        assert_eq!(
            redact_user_paths(r"\\HOST\Users\someone\share"),
            r"\\HOST\Users\[REDACTED]\share"
        );
        // Unix + macOS homes, including a NON-current-machine name
        assert_eq!(
            redact_user_paths("path /home/alice/proj/x.py and /Users/bob/y"),
            "path /home/[REDACTED]/proj/x.py and /Users/[REDACTED]/y"
        );
        // segment ends at whitespace/quote
        assert_eq!(
            redact_user_paths(r#"log at "C:\Users\name" end"#),
            r#"log at "C:\Users\[REDACTED]" end"#
        );
        // untouched text stays byte-identical
        assert_eq!(redact_user_paths("no paths here"), "no paths here");
    }

    #[test]
    fn user_path_redaction_survives_escaped_and_odd_paths() {
        let cases: &[(&str, &str)] = &[
            // The spawn line as 0.1.248 and earlier wrote it: Debug formatting
            // doubles every backslash. Logs in this shape are already on disk.
            (
                r#"spawn: "C:\\Users\\alice\\AppData\\python.exe" "server.py" (cwd "C:\\Users\\alice\\app")"#,
                r#"spawn: "C:\\Users\\[REDACTED]\\AppData\\python.exe" "server.py" (cwd "C:\\Users\\[REDACTED]\\app")"#,
            ),
            // Escaped UNC form
            (r"\\\\HOST\\Users\\someone\\share", r"\\\\HOST\\Users\\[REDACTED]\\share"),
            // Windows with forward slashes, and mixed separators
            (
                "C:/Users/alice/x and C:\\Users/bob\\y",
                "C:/Users/[REDACTED]/x and C:\\Users/[REDACTED]\\y",
            ),
            // A profile folder with a space must not leak its second word
            (r"C:\Users\John Smith\AppData", r"C:\Users\[REDACTED]\AppData"),
            (r#""C:\Users\John Smith""#, r#""C:\Users\[REDACTED]""#),
            // Non-ASCII names, including text whose lowercase changes byte
            // length ('İ' is 2 bytes, its lowercase "i̇" is 3) BEFORE the
            // match, which misaligns offsets taken from a lowercased copy.
            (r"C:\Users\Jörg\x", r"C:\Users\[REDACTED]\x"),
            (r"İİİİ C:\Users\İlker\x", r"İİİİ C:\Users\[REDACTED]\x"),
            ("ẞẞ Ⱥ /home/ẞtraße/x", "ẞẞ Ⱥ /home/[REDACTED]/x"),
        ];
        let failed: Vec<String> = cases
            .iter()
            .filter_map(|(input, want)| {
                let got = std::panic::catch_unwind(|| redact_user_paths(input))
                    .unwrap_or_else(|_| "<panicked>".to_string());
                (got != *want).then(|| format!("\n  in:   {input}\n  got:  {got}\n  want: {want}"))
            })
            .collect();
        assert!(failed.is_empty(), "{} of {} cases wrong:{}", failed.len(), cases.len(), failed.concat());
    }

    // Gaps left by the first pass, each a shape a real report can carry:
    // removable media (udisks2 mounts under /run/media/<user>, Debian's
    // /media/<user>), and the sidecar's `err:` lines, which are json.dumps
    // text, so a non-ASCII name arrives as \uXXXX escapes. The escapes here
    // spell plain letters so the fixtures hold only placeholder names.
    #[test]
    fn user_path_redaction_covers_removable_media_and_json_escapes() {
        let cases: &[(&str, &str)] = &[
            ("/run/media/alice/USB/part.step", "/run/media/[REDACTED]/USB/part.step"),
            (
                "FileNotFoundError: [Errno 2] No such file or directory: '/media/alice/KINGSTON/logo.png'",
                "FileNotFoundError: [Errno 2] No such file or directory: '/media/[REDACTED]/KINGSTON/logo.png'",
            ),
            // An escape inside the name, at its start, and a /home name of escapes
            (
                r#"err: {"source": "C:\\Users\\ali\u0063e\\Desktop\\part.step"}"#,
                r#"err: {"source": "C:\\Users\\[REDACTED]\\Desktop\\part.step"}"#,
            ),
            (
                r#"{"source": "C:\\Users\\\u0061lice\\x.step"}"#,
                r#"{"source": "C:\\Users\\[REDACTED]\\x.step"}"#,
            ),
            (
                r#"err: {"imagePath": "/home/\u0062o\u0062/logo.png"}"#,
                r#"err: {"imagePath": "/home/[REDACTED]/logo.png"}"#,
            ),
            // A login that merely LOOKS like an escape (u + four hex digits)
            // after an escaped backslash: the backslash pair is the separator,
            // and the output must keep both halves or the JSON breaks.
            (
                r#"{"source":"C:\\Users\\u1234\\Desktop\\part.step"}"#,
                r#"{"source":"C:\\Users\\[REDACTED]\\Desktop\\part.step"}"#,
            ),
            (r"spawn: C:\Users\u1234\AppData", r"spawn: C:\Users\[REDACTED]\AppData"),
            // Accepted over-redaction, pinned so it stays a decision
            (r"C:\Users\alice\u1234\x", r"C:\Users\[REDACTED]\x"),
            ("/media/cdrom/x", "/media/[REDACTED]/x"),
            // Prose that names the words without a path stays byte-identical
            ("see Users/Guide and the home/garden page", "see Users/Guide and the home/garden page"),
        ];
        let failed: Vec<String> = cases
            .iter()
            .filter_map(|(input, want)| {
                let got = std::panic::catch_unwind(|| redact_user_paths(input))
                    .unwrap_or_else(|_| "<panicked>".to_string());
                (got != *want).then(|| format!("\n  in:   {input}\n  got:  {got}\n  want: {want}"))
            })
            .collect();
        assert!(failed.is_empty(), "{} of {} cases wrong:{}", failed.len(), cases.len(), failed.concat());
    }

    /// A log file under the OS temp dir, removed on Drop.
    struct TmpLog(std::path::PathBuf);
    impl TmpLog {
        fn new(label: &str, content: &[u8]) -> Self {
            let path = std::env::temp_dir()
                .join(format!("sindricad-test-{label}-{}.log", std::process::id()));
            std::fs::write(&path, content).expect("write tmp log");
            TmpLog(path)
        }
    }
    impl Drop for TmpLog {
        fn drop(&mut self) {
            let _ = std::fs::remove_file(&self.0);
        }
    }

    #[test]
    fn log_tail_starts_on_a_line_boundary() {
        let log = "[sidecar] version 0.1.251\n[sidecar] spawn ok\n[sidecar] LISTENING 8765\n";
        let tmp = TmpLog::new("tail-lines", log.as_bytes());
        let tail = |max| read_log_tail_at(&tmp.0, max).expect("log reads");
        // cut mid-line: the partial line is dropped
        assert_eq!(tail(30), "[sidecar] LISTENING 8765\n");
        // cut exactly at a line start: that line is kept whole
        assert_eq!(tail(25), "[sidecar] LISTENING 8765\n");
        assert_eq!(tail(1000), log);
        // nothing to snap to: keep the tail rather than send nothing
        let flat = TmpLog::new("tail-flat", b"abcdefgh");
        assert_eq!(read_log_tail_at(&flat.0, 3).as_deref(), Some("fgh"));
    }

    // The byte cut used to land wherever LOG_TAIL_BYTES fell, so the first line
    // could start mid-name, past the `Users\` anchor the redactor needs.
    #[test]
    fn log_tail_cut_inside_a_user_path_cannot_leak_the_name() {
        let head = "SindriCAD 0.1.251\nspawn: C:\\Users\\al";
        let rest_of_spawn = "ice\\AppData\\Local\\SindriCAD\\python.exe\n";
        let filler = "[sidecar] ok\n".repeat((LOG_TAIL_BYTES - rest_of_spawn.len()) / 13);
        let pad = "#".repeat(LOG_TAIL_BYTES - rest_of_spawn.len() - filler.len());
        let filler = format!("{pad}{filler}");
        let log = format!("{head}{rest_of_spawn}{filler}");
        assert_eq!(log.len() - LOG_TAIL_BYTES, head.len(), "the cut must land inside the name");

        let tmp = TmpLog::new("tail-cut", log.as_bytes());
        let tail = read_log_tail_at(&tmp.0, LOG_TAIL_BYTES).expect("log reads");
        let sent = redact_user_paths(&tail);
        assert!(!sent.contains("ice"), "partial name leaked: {:?}", &sent[..60]);
        assert_eq!(sent, filler);
    }

    // An import records the dialog path in `source`, an image texture its file
    // in `imagePath`; both ride along when the user attaches the document.
    // Only those path fields are scrubbed: the user's own names and text are not.
    #[test]
    fn attached_document_paths_are_redacted_and_still_json() {
        let doc = r#"{"bodyNames":{"b1":"alice's bracket","b2":"copied from /home/alice/old"},"features":[{"id":"f1","type":"import","source":"C:\\Users\\u1234\\Desktop\\part.step"},{"id":"f2","type":"import","source":"/run/media/alice/USB/scan.stl"},{"id":"f3","type":"texture","imagePath":"/media/bob/K/logo.png"},{"id":"f4","type":"sketch","entities":[{"id":"e1","kind":"line","source":{"kind":"edge","body":"b1"}}]}]}"#;
        let body = build_report_body("crash", "0.1.251", "", "", true, None, &[], Some(doc), None, None)
            .expect("the report builds");
        let d = &body["document_json"];
        assert!(d.is_object(), "document must still be JSON: {d}");
        assert_eq!(d["features"][0]["source"], r"C:\Users\[REDACTED]\Desktop\part.step");
        assert_eq!(d["features"][1]["source"], "/run/media/[REDACTED]/USB/scan.stl");
        assert_eq!(d["features"][2]["imagePath"], "/media/[REDACTED]/K/logo.png");
        assert_eq!(d["features"][3]["entities"][0]["source"]["body"], "b1");
        assert_eq!(d["bodyNames"]["b1"], "alice's bracket");
        assert_eq!(d["bodyNames"]["b2"], "copied from /home/alice/old");

        // a path-free document arrives exactly as parsed
        let plain = r#"{"bodyNames":{"b1":"my/home\nstuff"},"features":[{"id":"f1","type":"box","source":"my home"}]}"#;
        let body = build_report_body("crash", "0.1.251", "", "", true, None, &[], Some(plain), None, None)
            .expect("the report builds");
        assert_eq!(body["document_json"], serde_json::from_str::<serde_json::Value>(plain).unwrap());
    }

    // GH #17: whether WebKit painted on the CPU is a fact the shell holds and
    // the frontend cannot see. It has to lead the uploaded trail of a busy
    // session (the frontend's 20-crumb tail would push it out otherwise), and a
    // user path in a variable's value is redacted like any crumb's.
    #[test]
    fn the_shells_gpu_facts_lead_the_report_and_are_redacted() {
        let facts = vec![
            "[gpu] Nvidia driver detected — disabling the WebKitGTK DMABUF renderer (issue #6). Set SINDRICAD_NO_GPU_WORKAROUND=1 to keep it.".to_string(),
            "[gpu] WebKit environment: WEBKIT_DISABLE_DMABUF_RENDERER=1 (set by SindriCAD), WEBKIT_EXEC_PATH=/home/alice/webkit (set by the user)".to_string(),
            "[gpu] WebKitGTK 2.52.6, hardware acceleration policy read back: never (every frame is painted on the CPU)".to_string(),
        ];
        let mut crumbs = vec!["[gpu] Apple GPU".to_string()];
        crumbs.extend((0..60).map(|i| format!("12:34:56 [info] noise {i}")));
        let body = build_report_body(
            "slow", "0.1.263", "", "2.52.6", true, None, &with_shell_facts(facts, crumbs), None, None, None,
        )
        .expect("the report builds");
        let sent: Vec<&str> = body["breadcrumbs"].as_array().unwrap().iter().map(|c| c.as_str().unwrap()).collect();
        let facts = sent[..sent.len() - 1].join("\n");
        let at = |needle: &str| facts.find(needle).unwrap_or_else(|| panic!("{needle} missing: {sent:?}"));
        assert!(at("[gpu] Nvidia driver detected") < at("WEBKIT_DISABLE_DMABUF_RENDERER=1 (set by SindriCAD)"));
        assert!(
            at("read back: never (every frame is painted on the CPU)") < at("[gpu] Apple GPU"),
            "the frontend's own sticky facts follow: {sent:?}"
        );
        assert!(sent.last().unwrap().ends_with("noise 59"));
        assert_eq!(sent.len(), MAX_CRUMBS);
        assert!(!serde_json::to_string(&body).unwrap().contains("alice"));
    }

    // The whole wire body, every user-supplied part carrying a name in a
    // different shape: none of them may reach the server.
    #[test]
    fn nothing_in_the_report_body_carries_a_username() {
        let description = r"Import of C:\Users\alice\Desktop\x.step crashes";
        let log_tail = "header\nerr: {\"imagePath\": \"/run/media/alice/USB/logo.png\"}\n".to_string();
        let crumbs = vec!["12:00:00 [error] can't read texture image '/media/bob/K/logo.png'".to_string()];
        let doc = r#"{"features":[{"id":"f1","type":"import","source":"C:\\Users\\u1234\\Desktop\\part.step"},{"id":"f2","type":"texture","imagePath":"/home/alice/logo.png"}]}"#;
        let body = build_report_body(
            description, "0.1.251", "", "", true, Some(log_tail), &crumbs, Some(doc), Some("en"), Some("bug"),
        )
        .expect("the report builds");
        let wire = serde_json::to_string(&body).unwrap();
        for name in ["alice", "bob", "u1234"] {
            assert!(!wire.contains(name), "{name} reached the wire: {wire}");
        }
        assert!(body["title"].as_str().unwrap().contains("[REDACTED]"));
        assert_eq!(
            body["breadcrumbs"][1],
            "12:00:00 [error] can't read texture image '/media/[REDACTED]/K/logo.png'"
        );
        assert_eq!(body["document_json"]["features"][0]["source"], r"C:\Users\[REDACTED]\Desktop\part.step");
    }

    #[test]
    fn fingerprint_is_stable_hex() {
        let a = fnv1a64_hex("0.1.48|geometry engine connection lost");
        assert_eq!(a.len(), 16);
        assert!(a.chars().all(|c| c.is_ascii_hexdigit()));
        assert_eq!(a, fnv1a64_hex("0.1.48|geometry engine connection lost"));
        assert_ne!(a, fnv1a64_hex("0.1.49|geometry engine connection lost"));
    }

    #[test]
    fn token_sanitization() {
        assert_eq!(sanitize_token("  ta_scad_abc123  ").as_deref(), Some("ta_scad_abc123"));
        assert_eq!(sanitize_token(""), None);
        assert_eq!(sanitize_token("   "), None);
        assert_eq!(sanitize_token("two words"), None);
        assert_eq!(sanitize_token("tab\there"), None);
        assert_eq!(sanitize_token("ctrl\u{7}char"), None);
        assert_eq!(sanitize_token(&"x".repeat(201)), None);
    }

    #[test]
    fn ta_url_validation() {
        assert!(valid_ta_url(&format!("{BASE}/profile?tab=3d-models")));
        assert!(valid_ta_url(BASE));
        assert!(!valid_ta_url("https://evil.example/phish"));
        assert!(!valid_ta_url("https://tinkeratlas.com.evil.example/"));
    }

    #[test]
    fn avatar_hosts() {
        assert!(avatar_url_allowed("https://tinkeratlas.com/a.png"));
        assert!(avatar_url_allowed("https://api.tinkeratlas.com/storage/v1/a.png"));
        assert!(!avatar_url_allowed("https://nottinkeratlas.com/a.png"));
        assert!(!avatar_url_allowed("http://api.tinkeratlas.com/a.png"));
        assert!(!avatar_url_allowed("file:///etc/passwd"));
    }

    #[test]
    fn callback_parsing() {
        assert_eq!(
            parse_callback("GET /callback?token=ta_scad_abc&state=deadbeef HTTP/1.1"),
            Some(("ta_scad_abc".into(), "deadbeef".into()))
        );
        assert_eq!(
            parse_callback("GET /callback?state=deadbeef&token=ta_scad_abc HTTP/1.1"),
            Some(("ta_scad_abc".into(), "deadbeef".into()))
        );
        assert_eq!(parse_callback("GET /favicon.ico HTTP/1.1"), None);
        assert_eq!(parse_callback("GET /callback?token=x HTTP/1.1"), None); // no state
        assert_eq!(parse_callback("POST /callback?token=x&state=y HTTP/1.1"), None);
    }

    #[test]
    fn query_value_encoding() {
        assert_eq!(
            encode_query_value("/sindricad/authorize?port=1234&state=ab"),
            "/sindricad/authorize%3Fport%3D1234%26state%3Dab"
        );
        assert_eq!(encode_query_value("plain/path"), "plain/path");
    }

    fn funding(data: serde_json::Value) -> Option<FundingGoal> {
        parse_funding(&serde_json::json!({ "success": true, "data": data }))
    }

    #[test]
    fn funding_keeps_only_the_numbers() {
        // the live shape, 2026-10-17, trimmed of milestones
        let body = serde_json::json!({
            "success": true,
            "data": {
                "goal_amount": 335, "current_amount": 147, "percentage": 44, "reset_day": 20,
                "month": 10, "year": 2026,
                "status_message": "$188 still needed to cover this month's running costs.",
                "urgency_level": "warning", "milestones": []
            }
        });
        assert_eq!(
            parse_funding(&body),
            Some(FundingGoal { goal: 335.0, current: 147.0, percentage: 44.0, reset_day: 20 })
        );
        // the wire form the webview reads: four numbers, no strings at all
        let wire = serde_json::to_value(parse_funding(&body).unwrap()).unwrap();
        let keys: Vec<&str> = wire.as_object().unwrap().keys().map(|k| k.as_str()).collect();
        assert_eq!(keys.len(), 4);
        assert!(wire.as_object().unwrap().values().all(|v| v.is_number()));
    }

    #[test]
    fn funding_refuses_what_it_should_not_draw() {
        let ok = serde_json::json!({ "goal_amount": 335, "current_amount": 147, "percentage": 44, "reset_day": 20 });
        let with = |key: &str, v: serde_json::Value| {
            let mut d = ok.clone();
            d[key] = v;
            funding(d)
        };
        let without = |key: &str| {
            let mut d = ok.clone();
            d.as_object_mut().unwrap().remove(key);
            funding(d)
        };
        assert!(funding(ok.clone()).is_some());
        assert!(parse_funding(&serde_json::json!({ "success": false, "data": ok.clone() })).is_none());
        assert!(parse_funding(&serde_json::json!({ "data": ok.clone() })).is_none());
        assert!(parse_funding(&serde_json::json!({ "success": true })).is_none());
        assert!(parse_funding(&serde_json::json!([1, 2, 3])).is_none());
        assert!(without("goal_amount").is_none());
        assert!(without("current_amount").is_none());
        assert!(without("reset_day").is_none());
        assert!(with("goal_amount", serde_json::json!(0)).is_none());
        assert!(with("goal_amount", serde_json::json!(-5)).is_none());
        assert!(with("goal_amount", serde_json::json!("335")).is_none());
        assert!(with("goal_amount", serde_json::json!(1e12)).is_none());
        assert!(with("current_amount", serde_json::json!(-1)).is_none());
        assert!(with("current_amount", serde_json::json!(null)).is_none());
        assert!(with("reset_day", serde_json::json!(0)).is_none());
        assert!(with("reset_day", serde_json::json!(32)).is_none());
        assert!(with("reset_day", serde_json::json!(20.5)).is_none());
        assert!(with("reset_day", serde_json::json!(-20)).is_none());
        // NaN and Infinity are not JSON; serde_json refuses them before parse_funding
        assert!(serde_json::from_slice::<serde_json::Value>(b"{\"goal_amount\": NaN}").is_err());
    }

    #[test]
    fn funding_percentage_is_clamped_and_honest() {
        let pct = |current: f64, percentage: serde_json::Value| {
            funding(serde_json::json!({
                "goal_amount": 100, "current_amount": current, "percentage": percentage, "reset_day": 1
            }))
            .unwrap()
            .percentage
        };
        assert_eq!(pct(50.0, serde_json::json!(250)), 99.0); // over 100 while unfunded
        assert_eq!(pct(50.0, serde_json::json!(-3)), 0.0);
        assert_eq!(pct(50.0, serde_json::json!("44")), 50.0); // not a number: derived
        assert_eq!(pct(50.0, serde_json::json!(null)), 50.0);
        assert_eq!(pct(99.6, serde_json::json!(99.6)), 99.0); // never "100%" short of the goal
        assert_eq!(pct(100.0, serde_json::json!(98)), 100.0); // met is met
        assert_eq!(pct(180.0, serde_json::json!(180)), 100.0);
    }

    #[test]
    fn model_mimes() {
        assert_eq!(model_mime("3mf"), "model/3mf");
        assert_eq!(model_mime("stl"), "model/stl");
        assert_eq!(model_mime("step"), "application/step");
        assert_eq!(model_mime("weird"), "application/octet-stream");
    }
}
