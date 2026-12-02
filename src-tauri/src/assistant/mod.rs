//! The in-app assistant (Labs): a chat panel whose model drives the open
//! document through the SAME action layer as an MCP client.
//!
//! ```text
//! panel (webview) ──invoke──▶ assistant (Rust) ──HTTPS──▶ provider
//!                 ◀──events──        │
//!                                    └──agent_ipc::dispatch("Assistant", tool)──▶ webview bridge
//! ```
//!
//! Why the loop lives in Rust: the API key never enters the webview (no XSS to
//! key path), the webview's CSP stays local-only (it never talks to a
//! provider), and every tool call goes through `agent_ipc::dispatch`, so the
//! write toggle, the approvals, the user-busy refusal and the audit log apply
//! exactly as they do to Claude Code over MCP.
//!
//! Nothing here runs at startup beyond reading the settings file: no network
//! call, no keychain access, until the user sends a message with the assistant
//! turned on in Labs.

pub mod anthropic;
pub mod keystore;
pub mod openai_chat;
pub mod openai_responses;
pub mod pricing;
pub mod settings;
pub mod sse;
pub mod turn;
pub mod wire;

use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use serde::Serialize;
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager};
use tokio::sync::watch;

use keystore::{FileStore, KeyError, OsKeychain, SecretStore};
use settings::{Provider, Settings};
use turn::{BoxFuture, Conversation, Event, Sink, ToolRunner, TurnConfig, TurnInput};
use wire::{RequestCtx, ToolSpec, Wire};

/// The assistant's client name in the action layer: on approval cards, the
/// timeline badge, undo labels and the audit log. Reserved: an MCP client that
/// calls itself this is renamed (agent_ipc::clean_client).
pub const CLIENT: &str = "Assistant";

/// The event the panel listens on.
pub const EVENT: &str = "assistant://event";

/// The static system prompt: no document content, no time, nothing per user,
/// so it caches with the tools.
pub const SYSTEM_PROMPT: &str = include_str!("system_prompt.md");

/// Tools the loop handles itself and the model is never offered:
/// approval_wait (the loop waits on the user's answer for the model).
const HIDDEN_TOOLS: &[&str] = &["approval_wait"];

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct CmdError {
    pub code: String,
    pub message: String,
}

fn cmd_err(code: &str, message: impl Into<String>) -> CmdError {
    CmdError { code: code.into(), message: message.into() }
}

/// What a conversation is bound to: changing any of it starts a new one
/// (history is in one format's shape, and a cache is per model).
#[derive(Debug, Clone, PartialEq)]
struct Binding {
    format: String,
    base_url: String,
    model: String,
}

struct Live {
    conv: Conversation,
    binding: Binding,
    tools: Option<Vec<ToolSpec>>,
}

pub struct AssistantState {
    settings: Mutex<Settings>,
    path: Option<PathBuf>,
    key_file: Option<PathBuf>,
    keychain: Box<dyn SecretStore>,
    live: Arc<tokio::sync::Mutex<Option<Live>>>,
    cancel: Mutex<Option<watch::Sender<bool>>>,
    busy: Arc<AtomicBool>,
    http: reqwest::Client,
    /// `SINDRI_AGENT=off` on this machine: the assistant's door to the
    /// document (agent_ipc::dispatch) is shut, so it does not start a turn at
    /// all, and the panel says why.
    agent_disabled: bool,
}

fn assistant_dir(app: &AppHandle) -> Option<PathBuf> {
    let dir = app.path().app_data_dir().ok()?.join("assistant");
    std::fs::create_dir_all(&dir).ok()?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if let Err(e) = std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700)) {
            eprintln!("[assistant] WARNING: could not narrow {dir:?} to 0700: {e}");
        }
    }
    Some(dir)
}

/// Manage the state. Reads the settings file and nothing else.
pub fn start(app: &AppHandle) {
    let dir = assistant_dir(app);
    let path = dir.as_ref().map(|d| d.join("settings.json"));
    let s = path.as_deref().map(settings::load).unwrap_or_default();
    println!("[assistant] {}", if s.enabled { "on (Labs)" } else { "off" });
    let http = http_client();
    // after agent_ipc::start, which reads SINDRI_AGENT
    let agent_disabled = crate::agent_ipc::is_disabled(app);
    app.manage(AssistantState {
        settings: Mutex::new(s),
        path,
        key_file: dir.map(|d| d.join("keys.json")),
        keychain: Box::new(OsKeychain),
        live: Arc::new(tokio::sync::Mutex::new(None)),
        cancel: Mutex::new(None),
        busy: Arc::new(AtomicBool::new(false)),
        http,
        agent_disabled,
    });
}

/// The one HTTP client the assistant talks to providers with.
///
/// It follows NO redirect. reqwest strips `Authorization` on a cross-host hop
/// but not Anthropic's `x-api-key`, and a 307/308 resends the body: a redirect
/// would hand the key and the conversation to a host the user never agreed
/// to. A model API has no reason to redirect, so a 3xx is an error (turn.rs).
pub fn http_client() -> reqwest::Client {
    reqwest::Client::builder()
        .connect_timeout(std::time::Duration::from_secs(20))
        .redirect(reqwest::redirect::Policy::none())
        .user_agent(concat!("SindriCAD/", env!("CARGO_PKG_VERSION")))
        .build()
        .expect("a TLS backend is compiled in")
}

/// The kill switch (agent_ipc::agent_stop) and the panel's Stop: drop the
/// stream; the tool call in flight finishes.
pub fn cancel_all(app: &AppHandle) {
    if let Some(st) = app.try_state::<AssistantState>() {
        st.cancel_turn();
    }
}

impl AssistantState {
    fn cancel_turn(&self) {
        if let Some(tx) = self.cancel.lock().unwrap_or_else(|e| e.into_inner()).as_ref() {
            let _ = tx.send(true);
        }
    }

    fn snapshot(&self) -> Settings {
        self.settings.lock().unwrap_or_else(|e| e.into_inner()).clone()
    }

    fn store(&self, s: Settings) -> Result<(), CmdError> {
        if let Some(p) = &self.path {
            settings::save(p, &s).map_err(|e| cmd_err("saveFailed", e))?;
        }
        *self.settings.lock().unwrap_or_else(|e| e.into_inner()) = s;
        Ok(())
    }

    fn secrets(&self, file: bool) -> Result<Box<dyn SecretStore + '_>, CmdError> {
        if file {
            let path = self.key_file.clone().ok_or_else(|| cmd_err("keyStoreFailed", "the app data folder is not available"))?;
            Ok(Box::new(FileStore { path }))
        } else {
            Ok(Box::new(BorrowedStore(self.keychain.as_ref())))
        }
    }
}

struct BorrowedStore<'a>(&'a dyn SecretStore);
impl SecretStore for BorrowedStore<'_> {
    fn set(&self, a: &str, s: &str) -> Result<(), KeyError> {
        self.0.set(a, s)
    }
    fn get(&self, a: &str) -> Result<Option<String>, KeyError> {
        self.0.get(a)
    }
    fn delete(&self, a: &str) -> Result<(), KeyError> {
        self.0.delete(a)
    }
}

fn key_err(e: KeyError) -> CmdError {
    cmd_err(e.code(), e.message().to_string())
}

/// What the panel shows of the settings, with what follows from them.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct View {
    pub settings: Settings,
    pub host: Option<String>,
    pub local: bool,
    pub official: bool,
    pub consented: bool,
    pub pricing: Option<pricing::Pricing>,
    pub busy: bool,
    /// SINDRI_AGENT=off: no tool calls, so no turns.
    pub agent_disabled: bool,
}

fn view(st: &AssistantState) -> View {
    let s = st.snapshot();
    let host = s.provider.as_ref().and_then(|p| settings::host(&p.base_url));
    let local = host.as_deref().map(settings::is_local).unwrap_or(false);
    let official = match (&s.provider, &host) {
        (Some(p), Some(h)) => settings::is_official(&p.format, h),
        _ => false,
    };
    let consented = host.as_ref().map(|h| s.consented_hosts.contains(h)).unwrap_or(false);
    let pricing = s.provider.as_ref().map(|p| pricing::pricing(&p.format, official, local, &p.model));
    View { settings: s, host, local, official, consented, pricing, busy: st.busy.load(Ordering::SeqCst), agent_disabled: st.agent_disabled }
}

#[tauri::command]
pub fn assistant_settings_get(state: tauri::State<'_, AssistantState>) -> View {
    view(&state)
}

/// Replace the settings (the key and the consent list are not touched here).
/// A different format, address or model starts a new conversation.
#[tauri::command]
pub async fn assistant_settings_set(state: tauri::State<'_, AssistantState>, settings: Settings) -> Result<View, CmdError> {
    let mut next = settings::sanitize(settings).map_err(|(c, m)| cmd_err(c, m))?;
    let cur = state.snapshot();
    next.consented_hosts = cur.consented_hosts.clone();
    if !next.enabled {
        state.cancel_turn();
    }
    let rebinding = next.provider.as_ref().map(|p| (&p.format, &p.base_url, &p.model)) != cur.provider.as_ref().map(|p| (&p.format, &p.base_url, &p.model));
    state.store(next)?;
    if rebinding {
        state.cancel_turn();
        if let Ok(mut live) = state.live.try_lock() {
            *live = None;
        }
    }
    Ok(view(&state))
}

/// What the native consent dialog says. The words come from the webview
/// (translated there); the host is put in by Rust, on its own line, and only
/// the user's click on the dialog grants anything.
#[derive(Debug, Clone, serde::Deserialize)]
pub struct ConsentPrompt {
    pub title: String,
    pub body: String,
    pub allow: String,
    pub cancel: String,
}

fn clean_label(s: &str, max: usize) -> String {
    s.chars().filter(|c| !c.is_control() || *c == '\n').take(max).collect::<String>().trim().to_string()
}

/// Withdraw consent for a host (no dialog needed), or ask for it. Granting is
/// NOT the webview's word: Rust shows a native dialog naming the host, and only
/// its Allow button adds the host. A script in the webview can therefore not
/// turn the assistant into a way to POST to any host it likes (the webview's
/// own CSP keeps it off the network). Only the current provider's host can be
/// granted.
#[tauri::command]
pub async fn assistant_consent(
    app: AppHandle,
    window: tauri::WebviewWindow,
    host: String,
    granted: bool,
    prompt: Option<ConsentPrompt>,
) -> Result<View, CmdError> {
    let st = app.state::<AssistantState>();
    let host = host.trim().to_ascii_lowercase();
    if !granted {
        let mut s = st.snapshot();
        s.consented_hosts.retain(|h| *h != host);
        st.cancel_turn();
        let s = settings::sanitize(s).map_err(|(c, m)| cmd_err(c, m))?;
        st.store(s)?;
        return Ok(view(&st));
    }
    let current = st.snapshot().provider.as_ref().and_then(|p| settings::host(&p.base_url));
    if current.as_deref() != Some(host.as_str()) {
        return Err(cmd_err("badHost", "consent is only asked for the provider that is set up"));
    }
    let prompt = prompt.ok_or_else(|| cmd_err("badRequest", "the consent dialog needs its words"))?;
    // one consent dialog at a time: a second click must not stack another
    static OPEN: AtomicBool = AtomicBool::new(false);
    if OPEN.swap(true, Ordering::SeqCst) {
        return Ok(view(&st));
    }
    struct Closing;
    impl Drop for Closing {
        fn drop(&mut self) {
            OPEN.store(false, Ordering::SeqCst);
        }
    }
    let _closing = Closing;
    let allowed = {
        use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
        let body = format!("{}\n\n{host}", clean_label(&prompt.body, 1200));
        let dialog = app
            .dialog()
            .message(body)
            .title(clean_label(&prompt.title, 120))
            .kind(MessageDialogKind::Warning)
            .buttons(MessageDialogButtons::OkCancelCustom(clean_label(&prompt.allow, 60), clean_label(&prompt.cancel, 60)))
            .parent(&window);
        tauri::async_runtime::spawn_blocking(move || dialog.blocking_show()).await.unwrap_or(false)
    };
    if allowed {
        // read again: the settings may have moved while the dialog was up
        let mut s = st.snapshot();
        let still = s.provider.as_ref().and_then(|p| settings::host(&p.base_url));
        if still.as_deref() == Some(host.as_str()) && !s.consented_hosts.contains(&host) {
            s.consented_hosts.push(host);
            let s = settings::sanitize(s).map_err(|(c, m)| cmd_err(c, m))?;
            st.store(s)?;
        }
    }
    Ok(view(&st))
}

fn account(s: &Settings) -> Result<String, CmdError> {
    let p = s.provider.as_ref().ok_or_else(|| cmd_err("noProvider", "set up a provider first"))?;
    let h = settings::host(&p.base_url).ok_or_else(|| cmd_err("badUrl", "the address has no host"))?;
    Ok(keystore::account(&p.format, &h))
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct KeyStatus {
    pub stored: bool,
    /// "keychain" or "file"
    pub storage: &'static str,
}

/// Store a key for the current provider. Write-only: nothing ever hands a key
/// back to the webview.
#[tauri::command]
pub async fn assistant_key_set(app: AppHandle, key: String) -> Result<KeyStatus, CmdError> {
    let key = keystore::clean_key(&key).map_err(|m| cmd_err("badKey", m))?;
    tauri::async_runtime::spawn_blocking(move || {
        let st = app.state::<AssistantState>();
        let s = st.snapshot();
        let acct = account(&s)?;
        st.secrets(s.key_file)?.set(&acct, &key).map_err(key_err)?;
        Ok(KeyStatus { stored: true, storage: if s.key_file { "file" } else { "keychain" } })
    })
    .await
    .map_err(|_| cmd_err("keyStoreFailed", "the key store did not answer"))?
}

#[tauri::command]
pub async fn assistant_key_clear(app: AppHandle) -> Result<KeyStatus, CmdError> {
    tauri::async_runtime::spawn_blocking(move || {
        let st = app.state::<AssistantState>();
        let s = st.snapshot();
        let acct = account(&s)?;
        st.secrets(s.key_file)?.delete(&acct).map_err(key_err)?;
        Ok(KeyStatus { stored: false, storage: if s.key_file { "file" } else { "keychain" } })
    })
    .await
    .map_err(|_| cmd_err("keyStoreFailed", "the key store did not answer"))?
}

/// Whether a key is stored for the current provider (never the key).
#[tauri::command]
pub async fn assistant_key_status(app: AppHandle) -> Result<KeyStatus, CmdError> {
    tauri::async_runtime::spawn_blocking(move || {
        let st = app.state::<AssistantState>();
        let s = st.snapshot();
        let acct = account(&s)?;
        let stored = st.secrets(s.key_file)?.get(&acct).map_err(key_err)?.is_some();
        Ok(KeyStatus { stored, storage: if s.key_file { "file" } else { "keychain" } })
    })
    .await
    .map_err(|_| cmd_err("keyStoreFailed", "the key store did not answer"))?
}

/// The user chose the 0600 file over the keychain (or back). The panel shows
/// the warning before it calls this.
#[tauri::command]
pub fn assistant_key_storage(state: tauri::State<'_, AssistantState>, file: bool) -> Result<View, CmdError> {
    let mut s = state.snapshot();
    s.key_file = file;
    state.store(s)?;
    Ok(view(&state))
}

/// A fresh conversation (the old one, and any turn in it, ends).
#[tauri::command]
pub async fn assistant_new(state: tauri::State<'_, AssistantState>) -> Result<String, CmdError> {
    state.cancel_turn();
    let mut live = state.live.lock().await;
    *live = None;
    Ok(new_id())
}

fn new_id() -> String {
    let mut b = [0u8; 8];
    let _ = getrandom::getrandom(&mut b);
    b.iter().map(|x| format!("{x:02x}")).collect()
}

/// The user undid the assistant's last turn from the panel: the model is told
/// with its next request.
#[tauri::command]
pub async fn assistant_note_undone(state: tauri::State<'_, AssistantState>) -> Result<(), CmdError> {
    let mut live = state.live.lock().await;
    if let Some(l) = live.as_mut() {
        l.conv.notes.push("The user undid every change you made in your last turn.".into());
    }
    Ok(())
}

#[tauri::command]
pub fn assistant_cancel(state: tauri::State<'_, AssistantState>) {
    state.cancel_turn();
}

/// Clears `busy` when dropped: on every early return, at the end of the turn,
/// and if the turn's task panics.
struct BusyGuard(Arc<AtomicBool>);
impl Drop for BusyGuard {
    fn drop(&mut self) {
        self.0.store(false, Ordering::SeqCst);
    }
}

/// What must still hold after the key read (which can sit behind a keychain
/// unlock dialog): the assistant still on, the same provider, and the host
/// still consented. The user may have changed any of it in the meantime.
fn still_allowed(s: &Settings, p: &Provider, host: &str) -> Result<(), CmdError> {
    if !s.enabled {
        return Err(cmd_err("disabled", "the assistant is off (Settings > Labs)"));
    }
    if s.provider.as_ref() != Some(p) {
        return Err(cmd_err("settingsChanged", "the provider changed; send again"));
    }
    if !s.consented_hosts.iter().any(|h| h == host) {
        return Err(cmd_err("consentNeeded", host.to_string()));
    }
    Ok(())
}

impl AssistantState {
    /// The turn's cancel channel, installed at once, so a Stop (or Labs off,
    /// consent withdrawn, the kill switch) that arrives while the turn is
    /// still being set up lands on THIS turn rather than on the last one.
    fn begin_turn(&self) -> watch::Receiver<bool> {
        let (tx, rx) = watch::channel(false);
        *self.cancel.lock().unwrap_or_else(|e| e.into_inner()) = Some(tx);
        rx
    }
}

/// Start (or continue) a turn. Answers at once; the turn reports through
/// `assistant://event`. Refused, with a code the panel words, when the
/// assistant is off, has no provider, model, consent or key, or is busy.
#[tauri::command]
pub async fn assistant_send(
    app: AppHandle,
    conversation_id: String,
    text: Option<String>,
    generation: Option<u64>,
) -> Result<(), CmdError> {
    let st = app.state::<AssistantState>();
    let s = st.snapshot();
    if !s.enabled {
        return Err(cmd_err("disabled", "the assistant is off (Settings > Labs)"));
    }
    if st.agent_disabled {
        return Err(cmd_err("agentDisabled", format!("agent access is off on this machine ({}=off)", crate::agent_ipc::DISABLE_ENV)));
    }
    let p = s.provider.clone().ok_or_else(|| cmd_err("noProvider", "set up a provider first"))?;
    let host = settings::host(&p.base_url).ok_or_else(|| cmd_err("badUrl", "the address has no host"))?;
    if !s.consented_hosts.contains(&host) {
        return Err(cmd_err("consentNeeded", host));
    }
    let text = match text.map(|t| t.trim().to_string()) {
        Some(t) if t.chars().count() > 20_000 => return Err(cmd_err("tooLong", "that message is too long")),
        Some(t) if t.is_empty() => None,
        other => other,
    };
    if st.busy.swap(true, Ordering::SeqCst) {
        return Err(cmd_err("busy", "a reply is still running"));
    }
    // released on every way out, the spawned turn included
    let busy = BusyGuard(st.busy.clone());
    let rx = st.begin_turn();

    let local = settings::is_local(&host);
    let official = settings::is_official(&p.format, &host);
    let key = {
        let app2 = app.clone();
        let file = s.key_file;
        let acct = keystore::account(&p.format, &host);
        let got = tauri::async_runtime::spawn_blocking(move || {
            let st = app2.state::<AssistantState>();
            st.secrets(file).and_then(|store| store.get(&acct).map_err(key_err))
        })
        .await;
        match got {
            Ok(Ok(k)) => k,
            Ok(Err(e)) => return Err(e),
            Err(_) => return Err(cmd_err("keyStoreFailed", "the key store did not answer")),
        }
    };
    if key.is_none() && !local {
        return Err(cmd_err("noKey", "add an API key for this provider"));
    }
    // the key read may have waited on an unlock dialog: look again
    if *rx.borrow() {
        return Err(cmd_err("cancelled", "stopped before it started"));
    }
    let s = st.snapshot();
    still_allowed(&s, &p, &host)?;

    let binding = Binding { format: p.format.clone(), base_url: p.base_url.clone(), model: p.model.clone() };
    let live = st.live.clone();
    let http = st.http.clone();
    let pricing = pricing::pricing(&p.format, official, local, &p.model);
    let app2 = app.clone();
    tauri::async_runtime::spawn(async move {
        let _busy = busy;
        let sink = AppSink { app: app2.clone(), conversation_id: conversation_id.clone() };
        let runner = AppRunner { app: app2.clone() };
        let mut guard = live.lock().await;
        let fresh = match guard.as_ref() {
            Some(l) => l.binding != binding || l.conv.id != conversation_id,
            None => true,
        };
        if fresh {
            *guard = Some(Live { conv: Conversation::new(conversation_id.clone()), binding: binding.clone(), tools: None });
        }
        let l = guard.as_mut().expect("just set");
        if l.tools.is_none() {
            match fetch_tools(&runner).await {
                Ok(t) => l.tools = Some(t),
                Err(e) => {
                    sink.emit(Event::Error { code: e.code.clone(), message: e.message });
                    sink.emit(Event::Done { stop: "error".into(), category: Some(e.code), detail: None });
                    return;
                }
            }
        }
        let cfg = TurnConfig {
            ctx: RequestCtx {
                base_url: binding.base_url.clone(),
                model: binding.model.clone(),
                effort: p.effort.clone(),
                max_output_tokens: s.max_output_tokens,
                system: SYSTEM_PROMPT.to_string(),
                tools: l.tools.clone().unwrap_or_default(),
                key,
                official,
                conversation_id: conversation_id.clone(),
            },
            pricing,
            max_tool_calls: s.max_tool_calls,
            max_usd: s.max_usd,
            max_requests: TurnConfig::requests_for(s.max_tool_calls),
            idle: turn::IDLE_TIMEOUT,
            format: binding.format.clone(),
            local,
        };
        let wire = wire_for(&binding.format);
        turn::run_turn(&mut l.conv, TurnInput { text, generation }, &cfg, wire.as_ref(), &http, &runner, &sink, rx).await;
    });
    Ok(())
}

pub fn wire_for(format: &str) -> Box<dyn Wire> {
    match format {
        "anthropic" => Box::new(anthropic::Anthropic),
        "openaiResponses" => Box::new(openai_responses::OpenAiResponses),
        _ => Box::new(openai_chat::OpenAiChat),
    }
}

/// The tool list from the app's own schema (what MCP clients get from
/// `tools/list`), minus what the loop handles itself. Fetched once per
/// conversation, so the request prefix stays byte-identical (caching).
pub async fn fetch_tools(runner: &dyn ToolRunner) -> Result<Vec<ToolSpec>, CmdError> {
    let r = runner.call("agent.tools".into(), json!({})).await;
    let list = r
        .pointer("/result/tools")
        .and_then(Value::as_array)
        .ok_or_else(|| cmd_err(r.pointer("/error/code").and_then(Value::as_str).unwrap_or("bridgeUnavailable"), "the app did not hand over its tool list"))?;
    let mut out: Vec<ToolSpec> = list
        .iter()
        .filter_map(|t| {
            let name = t.get("name")?.as_str()?.to_string();
            if HIDDEN_TOOLS.contains(&name.as_str()) {
                return None;
            }
            Some(ToolSpec {
                name,
                description: t.get("description").and_then(Value::as_str).unwrap_or("").to_string(),
                schema: t.get("inputSchema").cloned().unwrap_or_else(|| json!({"type":"object"})),
            })
        })
        .collect();
    // deterministic order: tools sit at the front of every cached prefix
    out.sort_by(|a, b| a.name.cmp(&b.name));
    Ok(out)
}

struct AppRunner {
    app: AppHandle,
}

/// EVALS ONLY: with `SINDRI_ASSISTANT_CALLS=<file>` set, every tool call and
/// its answer is appended to that file in the broker-log shape the AI-control
/// checker reads (`{at, tool, client, params, seconds, reply}`), so an in-app
/// run can be graded like an MCP one. It holds document content (parameter
/// names, values), which is why it is opt-in by environment and off otherwise.
/// Never a key: no tool call carries one.
const CALLS_ENV: &str = "SINDRI_ASSISTANT_CALLS";

impl ToolRunner for AppRunner {
    fn call(&self, tool: String, params: Value) -> BoxFuture<'_, Value> {
        Box::pin(async move {
            let log = std::env::var_os(CALLS_ENV).filter(|v| !v.is_empty()).map(PathBuf::from);
            let started = std::time::SystemTime::now();
            let logged = log.as_ref().map(|_| (tool.clone(), params.clone()));
            let reply = crate::agent_ipc::dispatch(&self.app, Some(CLIENT.to_string()), tool, params).await;
            if let (Some(path), Some((tool, params))) = (log, logged) {
                let line = json!({
                    "at": iso_utc(started),
                    "tool": tool,
                    "client": CLIENT,
                    "params": params,
                    "seconds": started.elapsed().map(|d| d.as_secs_f64()).unwrap_or(0.0),
                    "reply": reply,
                });
                use std::io::Write;
                if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(&path) {
                    let _ = writeln!(f, "{line}");
                }
            }
            reply
        })
    }
}

/// `2026-12-02T17:35:42.735Z` for a system time (UTC), without a date crate.
pub fn iso_utc(t: std::time::SystemTime) -> String {
    let d = t.duration_since(std::time::UNIX_EPOCH).unwrap_or_default();
    let secs = d.as_secs() as i64;
    let (days, rem) = (secs.div_euclid(86_400), secs.rem_euclid(86_400));
    // civil-from-days (Howard Hinnant)
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + i64::from(month <= 2);
    format!(
        "{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}.{:03}Z",
        rem / 3600,
        rem % 3600 / 60,
        rem % 60,
        d.subsec_millis()
    )
}

struct AppSink {
    app: AppHandle,
    conversation_id: String,
}

impl Sink for AppSink {
    fn emit(&self, ev: Event) {
        let mut v = serde_json::to_value(&ev).unwrap_or_else(|_| json!({"kind":"error","code":"internal","message":"event"}));
        if let Some(o) = v.as_object_mut() {
            o.insert("conversationId".into(), json!(self.conversation_id));
        }
        let _ = self.app.emit(EVENT, v);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Fixed(Value);
    impl ToolRunner for Fixed {
        fn call(&self, _t: String, _p: Value) -> BoxFuture<'_, Value> {
            let v = self.0.clone();
            Box::pin(async move { v })
        }
    }

    #[test]
    fn the_tool_list_hides_approval_wait_and_is_sorted() {
        let r = Fixed(json!({"ok": true, "result": {"tools": [
            {"name": "doc_read", "description": "r", "inputSchema": {"type":"object"}},
            {"name": "approval_wait", "description": "w", "inputSchema": {"type":"object"}},
            {"name": "build_status", "description": "b", "inputSchema": {"type":"object"}}
        ]}}));
        let tools = tauri::async_runtime::block_on(fetch_tools(&r)).unwrap();
        let names: Vec<&str> = tools.iter().map(|t| t.name.as_str()).collect();
        assert_eq!(names, vec!["build_status", "doc_read"]);
        let bad = Fixed(json!({"ok": false, "error": {"code": "bridgeUnavailable", "message": "x"}}));
        assert_eq!(tauri::async_runtime::block_on(fetch_tools(&bad)).unwrap_err().code, "bridgeUnavailable");
    }

    fn state(keychain: keystore::tests::MemStore, dir: &std::path::Path) -> AssistantState {
        AssistantState {
            settings: Mutex::new(Settings::default()),
            path: Some(dir.join("settings.json")),
            key_file: Some(dir.join("keys.json")),
            keychain: Box::new(keychain),
            live: Arc::new(tokio::sync::Mutex::new(None)),
            cancel: Mutex::new(None),
            busy: Arc::new(AtomicBool::new(false)),
            http: reqwest::Client::new(),
            agent_disabled: false,
        }
    }

    #[test]
    fn no_keychain_says_so_and_the_opt_in_file_works() {
        let dir = std::env::temp_dir().join(format!("sindri-assistant-keys-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let st = state(keystore::tests::MemStore { unavailable: true, ..Default::default() }, &dir);
        let e = st.secrets(false).unwrap().set("anthropic@api.anthropic.com", "sk-1").unwrap_err();
        assert_eq!(e.code(), "noKeychain");
        assert!(!dir.join("keys.json").exists(), "nothing falls back to a file on its own");
        st.secrets(true).unwrap().set("anthropic@api.anthropic.com", "sk-1").unwrap();
        assert_eq!(st.secrets(true).unwrap().get("anthropic@api.anthropic.com").unwrap().as_deref(), Some("sk-1"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn the_keychain_is_used_when_it_answers() {
        let dir = std::env::temp_dir().join(format!("sindri-assistant-keys2-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let st = state(keystore::tests::MemStore::default(), &dir);
        st.secrets(false).unwrap().set("openaiChat@openrouter.ai", "sk-2").unwrap();
        assert_eq!(st.secrets(false).unwrap().get("openaiChat@openrouter.ai").unwrap().as_deref(), Some("sk-2"));
        assert!(!dir.join("keys.json").exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn the_settings_view_never_carries_a_key() {
        let dir = std::env::temp_dir().join(format!("sindri-assistant-view-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let st = state(keystore::tests::MemStore::default(), &dir);
        st.secrets(false).unwrap().set("anthropic@api.anthropic.com", "sk-ant-secret").unwrap();
        let mut s = Settings::default();
        s.provider = Some(settings::Provider { format: "anthropic".into(), base_url: "https://api.anthropic.com".into(), model: "claude-opus-5-5".into(), effort: None });
        st.store(s).unwrap();
        let v = serde_json::to_string(&view(&st)).unwrap();
        assert!(!v.contains("sk-ant"));
        assert!(v.contains("\"official\":true"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn iso_times_for_the_eval_log() {
        use std::time::{Duration, UNIX_EPOCH};
        assert_eq!(iso_utc(UNIX_EPOCH), "1970-01-01T00:00:00.000Z");
        assert_eq!(iso_utc(UNIX_EPOCH + Duration::from_millis(1_796_232_942_735)), "2026-12-02T17:35:42.735Z");
        assert_eq!(iso_utc(UNIX_EPOCH + Duration::from_secs(951_782_400)), "2000-02-29T00:00:00.000Z");
    }

    #[test]
    fn a_stop_during_setup_lands_on_the_new_turn() {
        let dir = std::env::temp_dir().join(format!("sindri-assistant-begin-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let st = state(keystore::tests::MemStore::default(), &dir);
        let old = st.begin_turn();
        let rx = st.begin_turn(); // the next send, before its key read
        st.cancel_turn(); // the user presses Stop while the keychain asks
        assert!(*rx.borrow(), "the Stop reached the turn being set up");
        assert!(!*old.borrow());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn what_changed_during_the_key_read_is_checked_again() {
        let p = settings::Provider { format: "anthropic".into(), base_url: "https://api.anthropic.com".into(), model: "claude-opus-5-5".into(), effort: None };
        let ok = Settings { enabled: true, provider: Some(p.clone()), consented_hosts: vec!["api.anthropic.com".into()], ..Default::default() };
        assert!(still_allowed(&ok, &p, "api.anthropic.com").is_ok());
        let off = Settings { enabled: false, ..ok.clone() };
        assert_eq!(still_allowed(&off, &p, "api.anthropic.com").unwrap_err().code, "disabled");
        let revoked = Settings { consented_hosts: vec![], ..ok.clone() };
        assert_eq!(still_allowed(&revoked, &p, "api.anthropic.com").unwrap_err().code, "consentNeeded");
        let other = Settings { provider: Some(settings::Provider { model: "claude-sonnet-5-5".into(), ..p.clone() }), ..ok.clone() };
        assert_eq!(still_allowed(&other, &p, "api.anthropic.com").unwrap_err().code, "settingsChanged");
    }

    #[test]
    fn the_busy_flag_is_released_even_by_a_panic() {
        let busy = Arc::new(AtomicBool::new(true));
        let b2 = busy.clone();
        let r = std::thread::spawn(move || {
            let _g = BusyGuard(b2);
            panic!("a turn that panics");
        })
        .join();
        assert!(r.is_err());
        assert!(!busy.load(Ordering::SeqCst));
    }

    #[test]
    fn the_system_prompt_is_static() {
        // nothing per request in front of the history: no time, no document
        assert!(!SYSTEM_PROMPT.contains("{"));
        assert!(SYSTEM_PROMPT.contains("⟦untrusted:"));
        assert!(!SYSTEM_PROMPT.contains('\u{2014}'), "no em dashes in copy");
    }
}
