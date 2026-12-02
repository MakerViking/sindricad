//! Broker between an external agent (an MCP client) and the LIVE document.
//!
//! The sidecar is STATELESS: the whole document is sent with every call, and the
//! frontend owns it. So nothing outside the app can see what the user is
//! actually looking at — a process that talks straight to the sidecar can only
//! ask about a document it supplies itself. That is precisely the gap the
//! throwaway `/tmp` probe could never close, and this module is what closes it.
//!
//! ```text
//! sindri_mcp (stdio MCP)  ──AF_UNIX + token──▶  agent_ipc  ──Tauri event──▶  webview
//!                         ◀──── JSON line ────             ◀── agent_result ──
//! ```
//!
//! READS ALWAYS, EDITS ONLY WHEN THE USER SAID SO. This layer forwards a tool
//! name and parameters and returns what the frontend hands back. Write tools
//! exist (`WRITE_TOOLS`: apply, undo, redo, approval wait, save, export), and
//! every write is DECIDED in the webview's policy layer, which has the document
//! and so is the only place that can tell "adds a feature" from "rewrites the
//! user's own work" and ask for approval. This layer is the SECOND wall: while
//! the user has not turned on "Let AI agents edit documents" it refuses every
//! write tool by name, before the webview hears about it, so an edit cannot get
//! through on a webview bug alone. The toggle lives here, in Rust, for that
//! reason, and Stop (`agent_stop`) turns it off as well as rotating the token.
//!
//! Every write the webview runs is appended to `audit.jsonl` (`agent_audit`); the
//! webview builds the record and keeps parameter values, names and keys out of it.
//!
//! **Why a socket and not loopback HTTP.** The Figma `127.0.0.1:3845` shape
//! produced MCP Inspector CVE-2025-49596. Origin validation does not save you:
//! under DNS rebinding the request genuinely IS same-origin. A Unix socket
//! removes the entire class, because a web page cannot open one.
//!
//! Be honest about what the token is: **filesystem-mode security**. Any process
//! running as this user can read the handshake file and drive this socket. It
//! defends against other users and against web content, not against you.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager};
use tokio::sync::oneshot;

/// How long the broker waits for the webview to answer one request.
///
/// Generous on purpose, and sized off measured work rather than a round number:
/// `massProperties` on the 356 MiB reference assembly takes 86 s, and a cold
/// `query` against it 44 s. A timeout under those turns "this is a big
/// assembly" into "the agent bridge is broken".
///
/// It exists at all because the failure it bounds is worse than a slow answer: a
/// webview that never replies (a modal dialog mid-frame, a wedged rebuild) would
/// otherwise hang the MCP client forever with no diagnosis.
const REQUEST_TIMEOUT: Duration = Duration::from_secs(180);

/// Refuse an oversized request line rather than buffer it. Nothing legitimate
/// comes close: the biggest real parameter set is a selector fingerprint.
const MAX_REQUEST_BYTES: usize = 256 * 1024;

/// The event the webview listens on, and the command it answers with.
const REQUEST_EVENT: &str = "agent://request";

/// The tools that change something: the document, or a file on disk. Refused by
/// name here while agent edits are off (see `write_wall`). `approval.wait` is on
/// the list because an approved wait RUNS the parked edit.
///
/// A new write tool in the webview's schema has to be added here too, or it is
/// guarded by the webview alone. Keep the two lists in step.
const WRITE_TOOLS: &[&str] = &["doc.apply", "doc.undo", "doc.redo", "approval.wait", "doc.save", "doc.export"];

/// The longest client name kept, in characters. It is a label on a badge and in
/// the audit log, not a place for a paragraph.
const MAX_CLIENT_CHARS: usize = 64;

/// One audit line, at most. A record is a handful of ids and codes; anything this
/// size is a bug in the webview (or parameter values that must not be logged).
const MAX_AUDIT_LINE: usize = 8 * 1024;

/// Past this the log is rotated to `audit.1.jsonl`, keeping one older generation:
/// a log that grows without bound on a machine left running is its own problem.
const MAX_AUDIT_BYTES: u64 = 5 * 1024 * 1024;

#[derive(Debug, Deserialize)]
struct WireRequest {
    token: String,
    /// The CLIENT's id. Echoed back untouched so the shim can correlate; never
    /// used as a key on this side, because it is attacker-chosen and two
    /// connections may reuse the same one.
    id: Value,
    tool: String,
    #[serde(default)]
    params: Value,
    /// The MCP client's own name for itself (`clientInfo.name`), as the shim
    /// heard it. SELF-REPORTED: anything can claim to be "Claude Code", so this
    /// is a label for the badge and the audit log and never a security boundary.
    /// Absent from an older shim, which is fine.
    #[serde(default)]
    client: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
struct RequestEvent {
    /// OUR id — a monotonic counter, the key into `pending`.
    seq: u64,
    tool: String,
    params: Value,
    /// "Let AI agents edit documents", read HERE for every request: this side
    /// owns the setting, so the webview never decides it on its own.
    writes: bool,
    /// The client name after `clean_client`, or null. Display and provenance only.
    client: Option<String>,
}

pub struct AgentIpc {
    /// Behind a lock because Stop ROTATES it. `serve` reads the current value for
    /// every line, so a connection that authenticated before Stop cannot keep
    /// sending on the old token.
    token: Mutex<String>,
    handshake: PathBuf,
    /// What the handshake's `socket` field says: the socket path, or the pipe
    /// name on Windows. Kept rather than recomputed, because the pipe name is
    /// built from the ORIGINAL token and has to survive a rotation unchanged.
    address: String,
    /// The socket file to remove on exit (None for a Windows pipe, which goes
    /// with its last handle). Not always beside the handshake: see socket_path.
    socket: Option<PathBuf>,
}

/// The requests parked on the webview, keyed by OUR sequence number. Separate
/// from `AgentIpc` (the MCP transport) and managed whether or not that comes
/// up, because the in-app assistant (assistant/) sends its tool calls through
/// the same door (`dispatch`) and must not depend on a socket it never uses.
pub struct Broker {
    seq: AtomicU64,
    /// seq -> (who asked, where the answer goes)
    pending: Mutex<HashMap<u64, (Option<String>, oneshot::Sender<Value>)>>,
}

impl Broker {
    fn new() -> Self {
        Broker { seq: AtomicU64::new(1), pending: Mutex::new(HashMap::new()) }
    }
}

/// The Settings toggle "Let AI agents edit documents" (off by default). Owned by
/// Rust, not the webview, because the broker has to read it too: it refuses the
/// write tools here when the toggle is off (`write_wall`), as a second wall that
/// does not depend on the webview being honest, and Stop turns it off from here.
/// Managed whether or not the bridge itself starts, so the Settings dialog
/// always has something to ask.
pub struct AgentSettings {
    writes: AtomicBool,
    /// None when the app data folder could not be made: the toggle then stays
    /// off and cannot be turned on, and says so.
    path: Option<PathBuf>,
    /// `SINDRI_AGENT=off` (plan 5.7): no bridge at all this launch, and the
    /// toggle cannot be turned on.
    disabled: bool,
}

/// The environment variable that turns the agent bridge off for a locked-down
/// machine (plan 5.7).
pub const DISABLE_ENV: &str = "SINDRI_AGENT";

/// Whether `SINDRI_AGENT` says off. `off` is the documented spelling; `0`,
/// `false`, `no` and `disabled` (any case, surrounding spaces ignored) mean the
/// same, because an administrator who writes one of those means it. Anything
/// else, an empty value included, leaves the bridge as it is.
fn disabled_by(value: Option<&std::ffi::OsStr>) -> bool {
    let Some(v) = value.and_then(|v| v.to_str()) else { return false };
    matches!(v.trim().to_ascii_lowercase().as_str(), "off" | "0" | "false" | "no" | "disabled")
}

/// With the bridge off, take down what an earlier launch left in `dir` (the
/// agent folder): a handshake would make a shim report "not accepting
/// connections" instead of nothing, and point at a socket that may still be
/// on disk after a crash. The socket goes only when it is one of OURS by name
/// (the `sock` beside the handshake, or the `sindricad-agent-<pid>.sock`
/// fallback): the path comes from a file, and a file is not trusted to name
/// what gets deleted. Never creates anything.
fn clear_stale_in(dir: &Path) {
    let handshake = dir.join("handshake.json");
    if let Some(sock) = std::fs::read_to_string(&handshake)
        .ok()
        .and_then(|t| serde_json::from_str::<Value>(&t).ok())
        .and_then(|v| v.get("socket").and_then(Value::as_str).map(PathBuf::from))
    {
        let ours = sock == dir.join("sock")
            || sock
                .file_name()
                .and_then(|n| n.to_str())
                .is_some_and(|n| n.starts_with("sindricad-agent-") && n.ends_with(".sock"));
        if ours {
            let _ = std::fs::remove_file(&sock);
        }
    }
    let _ = std::fs::remove_file(dir.join("sock"));
    let _ = std::fs::remove_file(&handshake);
}

/// What `dispatch` answers with the bridge off, before parking anything.
fn disabled_refusal(disabled: bool) -> Option<Value> {
    disabled.then(|| err("agentDisabled", &format!("agent access is off on this machine ({DISABLE_ENV}=off)")))
}

/// The same, for Rust callers (the in-app assistant reads it at launch).
pub(crate) fn is_disabled(app: &AppHandle) -> bool {
    app.try_state::<AgentSettings>().is_some_and(|s| s.disabled)
}

/// Whether agent access is switched off on this machine (`SINDRI_AGENT=off`).
/// The Settings dialog shows the toggle disabled, with why, when it is.
#[tauri::command]
pub fn agent_disabled(state: tauri::State<'_, AgentSettings>) -> bool {
    state.disabled
}

/// The toggle as a settings file reads: on ONLY when it says `true` in so many
/// words. A missing, unreadable or hand-mangled file is off, never on.
fn writes_enabled_in(text: Option<&str>) -> bool {
    text.and_then(|t| serde_json::from_str::<Value>(t).ok())
        .and_then(|v| v.get("writesEnabled").and_then(Value::as_bool))
        .unwrap_or(false)
}

/// Write the toggle, keeping any other key in the file (a newer build may have
/// added one). Written beside and renamed over, so a crash mid-write leaves the
/// old file rather than half a file.
fn save_writes_enabled(path: &Path, on: bool) -> Result<(), String> {
    let mut v = std::fs::read_to_string(path)
        .ok()
        .and_then(|t| serde_json::from_str::<Value>(&t).ok())
        .filter(Value::is_object)
        .unwrap_or_else(|| json!({}));
    v["writesEnabled"] = Value::Bool(on);
    let tmp = path.with_extension("json.tmp");
    let text = serde_json::to_string_pretty(&v).map_err(|e| e.to_string())?;
    std::fs::write(&tmp, text).map_err(|e| e.to_string())?;
    std::fs::rename(&tmp, path).map_err(|e| e.to_string())
}

/// Whether agents may edit documents. Read by the Settings dialog.
#[tauri::command]
pub fn agent_writes_get(state: tauri::State<'_, AgentSettings>) -> bool {
    state.writes.load(Ordering::SeqCst)
}

/// Turn agent edits on or off, kept across restarts.
#[tauri::command]
pub fn agent_writes_set(state: tauri::State<'_, AgentSettings>, on: bool) -> Result<(), String> {
    if state.disabled && on {
        return Err(format!("agent access is off on this machine ({DISABLE_ENV}=off)"));
    }
    let path = state.path.as_ref().ok_or("the app data folder is not available")?;
    save_writes_enabled(path, on)?;
    state.writes.store(on, Ordering::SeqCst);
    println!("[agent] edits by agents turned {}", if on { "on" } else { "off" });
    Ok(())
}

/// Read the toggle at launch and manage it. Never fails: no folder, no file or
/// a bad file all mean off.
fn load_settings(app: &AppHandle, disabled: bool) -> AgentSettings {
    if disabled {
        // The file is left as it is: edits come back as the user set them once
        // the variable is gone. Nothing is created under app data either.
        return AgentSettings { writes: AtomicBool::new(false), path: None, disabled };
    }
    let path = agent_dir(app).ok().map(|d| d.join("settings.json"));
    let text = path.as_ref().and_then(|p| std::fs::read_to_string(p).ok());
    let on = writes_enabled_in(text.as_deref());
    println!("[agent] edits by agents: {}", if on { "on" } else { "off" });
    AgentSettings { writes: AtomicBool::new(on), path, disabled }
}

/// Unicode's format characters (general category Cf, as of Unicode 15.1):
/// invisible, and some of them REORDER the text around them. A client name with
/// U+202E in it would read backwards on the badge, so "edoC edualC" can show as
/// whatever an attacker likes. Spelled out because the std library has no
/// category table and a crate for one table is not worth an ungated dependency.
const FORMAT_CHARS: &[(u32, u32)] = &[
    (0x00AD, 0x00AD),
    (0x0600, 0x0605),
    (0x061C, 0x061C),
    (0x06DD, 0x06DD),
    (0x070F, 0x070F),
    (0x0890, 0x0891),
    (0x08E2, 0x08E2),
    (0x180E, 0x180E),
    (0x200B, 0x200F),
    (0x202A, 0x202E),
    (0x2060, 0x2064),
    (0x2066, 0x206F),
    (0xFEFF, 0xFEFF),
    (0xFFF9, 0xFFFB),
    (0x110BD, 0x110BD),
    (0x110CD, 0x110CD),
    (0x13430, 0x1343F),
    (0x1BCA0, 0x1BCA3),
    (0x1D173, 0x1D17A),
    (0xE0001, 0xE0001),
    (0xE0020, 0xE007F),
];

fn is_format_char(c: char) -> bool {
    let c = c as u32;
    FORMAT_CHARS.iter().any(|&(lo, hi)| (lo..=hi).contains(&c))
}

/// The client's self-reported name, made safe to show: controls (Cc) and format
/// characters (Cf, the bidi overrides among them) dropped, any run of whitespace
/// one space, trimmed, at most 64 characters (cut by CHARACTER: a byte cut can
/// land inside one). Nothing left means no name at all.
///
/// Whitespace is turned into a space BEFORE controls are dropped, so a tab
/// between two words separates them instead of gluing them together.
fn clean_client(raw: Option<&str>) -> Option<String> {
    let kept: String = raw?
        .chars()
        .filter_map(|c| {
            if c.is_whitespace() {
                Some(' ')
            } else if c.is_control() || is_format_char(c) {
                None
            } else {
                Some(c)
            }
        })
        .collect();
    let collapsed = kept.split_whitespace().collect::<Vec<_>>().join(" ");
    let capped: String = collapsed.chars().take(MAX_CLIENT_CHARS).collect();
    let name = capped.trim_end();
    if name.is_empty() {
        return None;
    }
    // The in-app assistant's name is reserved: an MCP client calling itself
    // that would share the assistant's session, and with it the user's
    // "Allow for this session" grant to the assistant.
    // Compared after folding look-alike letters (Cyrillic "А", fullwidth "Ａ"),
    // so "Аssistant" cannot pass for it on a chip either.
    if skeleton(name) == crate::assistant::CLIENT.to_ascii_lowercase() {
        return Some(format!("{name} (MCP)"));
    }
    Some(name.to_string())
}

/// A name folded for look-alike comparison: lowercase ASCII where a letter
/// has a common Cyrillic, Greek or fullwidth double. Not a full Unicode
/// confusables table, just the doubles of the Latin letters that matter.
fn skeleton(name: &str) -> String {
    name.chars()
        .map(|c| {
            let c = match c {
                // fullwidth ASCII
                '\u{FF01}'..='\u{FF5E}' => char::from_u32(c as u32 - 0xFEE0).unwrap_or(c),
                _ => c,
            };
            match c {
                'А' | 'а' | 'Α' | 'α' => 'a',
                'В' | 'в' | 'Β' | 'β' => 'b',
                'С' | 'с' | 'Ϲ' | 'ϲ' => 'c',
                'Е' | 'е' | 'Ε' | 'ε' => 'e',
                'Н' | 'н' | 'Η' => 'h',
                'І' | 'і' | 'Ι' | 'ι' | 'Ӏ' | 'ӏ' | 'ı' => 'i',
                'Ј' | 'ј' => 'j',
                'К' | 'к' | 'Κ' | 'κ' => 'k',
                'М' | 'м' | 'Μ' => 'm',
                'Ν' | 'ν' => 'n',
                'О' | 'о' | 'Ο' | 'ο' => 'o',
                'Р' | 'р' | 'Ρ' | 'ρ' => 'p',
                'Ѕ' | 'ѕ' => 's',
                'Т' | 'т' | 'Τ' | 'τ' => 't',
                'Х' | 'х' | 'Χ' | 'χ' => 'x',
                'У' | 'у' | 'Υ' | 'γ' => 'y',
                _ => c.to_ascii_lowercase(),
            }
        })
        .filter(|c| !c.is_whitespace())
        .collect()
}

/// The second wall: a write tool while agent edits are off gets this refusal,
/// and the webview never hears of it. None means "not this wall's business"
/// (a read, or edits are on); the webview's policy still decides every write.
fn write_wall(tool: &str, writes: bool) -> Option<Value> {
    if writes || !WRITE_TOOLS.contains(&tool) {
        return None;
    }
    Some(err(
        "writesDisabled",
        "agents may not edit documents on this machine: the user can turn on \"Let AI agents edit documents\" in Settings",
    ))
}

/// The kill switch: the chip's Stop. In this order, because each step closes a
/// door the next one would otherwise leave open:
///
///  1. Agent edits OFF, and saved off. Rotating the token alone disconnects
///     nobody: the shim re-reads the handshake on every call, so it would simply
///     pick up the new token and carry on editing.
///  2. A new token, written to the handshake. Anything holding the old one (a
///     connection mid-conversation, a copy of the old file) is refused from the
///     next line on.
///  3. Every request still waiting on the webview is answered "stopped", so no
///     client hangs on a Stop and nothing parked finishes after it.
///
/// Every step is attempted even when an earlier one fails: a kill switch that
/// stops halfway because a settings file was read-only is worse than one that
/// does what it can and says what it could not.
#[tauri::command]
pub fn agent_stop(app: AppHandle) -> Result<(), String> {
    let mut failures: Vec<String> = Vec::new();

    if let Some(settings) = app.try_state::<AgentSettings>() {
        // The atomic first: it is what every request reads, and it cannot fail.
        settings.writes.store(false, Ordering::SeqCst);
        if let Some(path) = &settings.path {
            if let Err(e) = save_writes_enabled(path, false) {
                failures.push(format!("edits are off now, but could not be saved off ({e})"));
            }
        }
    }

    // The in-app assistant stops too: its stream is dropped and the tool call
    // in flight finishes (assistant::cancel_all). Before the parked requests
    // are answered below, so a turn waiting on one sees "stopped" and ends.
    crate::assistant::cancel_all(&app);

    // Every MCP request still waiting on the webview is answered "stopped", so
    // no client hangs on a Stop and nothing parked finishes after it.
    if let Some(broker) = app.try_state::<Broker>() {
        for tx in broker.drain_for_stop() {
            // A dropped receiver means that request already timed out; nothing to tell.
            let _ = tx.send(err("stopped", "the user stopped agent access"));
        }
    }

    let Some(state) = app.try_state::<AgentIpc>() else {
        // No bridge, so no token to rotate. Edits are off.
        println!("[agent] stopped by the user: edits off (the bridge was not running)");
        return if failures.is_empty() { Ok(()) } else { Err(failures.join("; ")) };
    };

    let token = random_token();
    // In memory FIRST: from this line on the old token is refused, whether or not
    // the file below can be written. If it cannot, agents stay locked out until
    // a restart, which is the safe way for a kill switch to fail.
    *state.token.lock().unwrap_or_else(|e| e.into_inner()) = token.clone();
    match handshake_body(&state.address, &token, std::process::id()) {
        Ok(body) => {
            if let Err(e) = write_handshake(&state.handshake, &body) {
                failures.push(format!("the old token is refused, but the new handshake could not be written ({e})"));
            }
        }
        Err(e) => failures.push(format!("the old token is refused, but the new handshake could not be built ({e})")),
    }

    println!("[agent] stopped by the user: edits off, token rotated");
    if failures.is_empty() {
        Ok(())
    } else {
        eprintln!("[agent] stop was incomplete: {}", failures.join("; "));
        Err(failures.join("; "))
    }
}

/// Append one record to `<app data>/agent/audit.jsonl`. The webview builds it
/// (time, client, tool, op kinds and ids, result, approval decision) and keeps
/// parameter values, names and keys out; this side only writes it down safely.
#[tauri::command]
pub fn agent_audit(app: AppHandle, record: Value) -> Result<(), String> {
    if app.try_state::<AgentSettings>().is_some_and(|s| s.disabled) {
        return Err("agent access is off on this machine".into());
    }
    let dir = agent_dir(&app)?;
    append_audit(&dir, &record)
}

/// The audit log's writer, kept free of Tauri so it can be tested on a real
/// filesystem: one compact JSON line per record, refused past 8 KiB, the log
/// rotated past 5 MiB, and owner-only from the moment it exists.
fn append_audit(dir: &Path, record: &Value) -> Result<(), String> {
    use std::io::Write;

    let mut line = serde_json::to_string(record).map_err(|e| e.to_string())?;
    if line.len() > MAX_AUDIT_LINE {
        return Err(format!("audit record too large ({} bytes, at most {MAX_AUDIT_LINE})", line.len()));
    }
    line.push('\n');

    let path = dir.join("audit.jsonl");
    if let Ok(meta) = std::fs::metadata(&path) {
        if meta.len() > MAX_AUDIT_BYTES {
            // Renamed OVER the older generation, so there is only ever one.
            std::fs::rename(&path, dir.join("audit.1.jsonl")).map_err(|e| format!("rotating {path:?}: {e}"))?;
        }
    }

    let mut opts = std::fs::OpenOptions::new();
    opts.append(true).create(true);
    // The mode is set in the same syscall that creates the file, so the log is
    // never briefly readable by others (the write_handshake rule).
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    let mut f = opts.open(&path).map_err(|e| format!("{path:?}: {e}"))?;

    // `mode` only applies on CREATE: a log that already exists keeps whatever it
    // had (an older build, a restore from backup, a hand edit). Narrow it, and
    // say so either way rather than leave a silent hole.
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        match f.metadata() {
            Ok(meta) if meta.permissions().mode() & 0o077 != 0 => {
                let was = meta.permissions().mode() & 0o777;
                match f.set_permissions(std::fs::Permissions::from_mode(0o600)) {
                    Ok(()) => eprintln!("[agent] narrowed {path:?} from {was:o} to 600"),
                    Err(e) => eprintln!("[agent] WARNING: {path:?} is {was:o} and could not be narrowed to 600: {e}"),
                }
            }
            Ok(_) => {}
            Err(e) => eprintln!("[agent] WARNING: cannot read the mode of {path:?}: {e}"),
        }
    }

    f.write_all(line.as_bytes()).map_err(|e| format!("{path:?}: {e}"))
}

impl Broker {
    /// Take every parked request a Stop answers "stopped": all but the in-app
    /// assistant's. Its loop is stopped already (assistant::cancel_all), and
    /// the call it has in flight (a doc_apply mid-commit) must come back with
    /// what REALLY happened: the webview's stop takes a landed batch back and
    /// says so. Answered "stopped" here, a change that committed would read as
    /// failed, and the model would make it twice.
    fn drain_for_stop(&self) -> Vec<oneshot::Sender<Value>> {
        let mut map = self.pending.lock().unwrap_or_else(|e| e.into_inner());
        let mcp: Vec<u64> = map
            .iter()
            .filter(|(_, (client, _))| client.as_deref() != Some(crate::assistant::CLIENT))
            .map(|(seq, _)| *seq)
            .collect();
        mcp.into_iter().filter_map(|seq| map.remove(&seq).map(|(_, tx)| tx)).collect()
    }

    /// Park a slot for one in-flight request and return its key + receiver.
    fn park(&self, client: Option<String>) -> (u64, oneshot::Receiver<Value>) {
        let seq = self.seq.fetch_add(1, Ordering::Relaxed);
        let (tx, rx) = oneshot::channel();
        // A poisoned lock here means a previous holder panicked while holding it.
        // Recover rather than propagate: the map is a plain HashMap of senders,
        // so there is no torn invariant to protect, and panicking every
        // subsequent request would turn one bad frame into a dead bridge.
        let mut map = self.pending.lock().unwrap_or_else(|e| e.into_inner());
        map.insert(seq, (client, tx));
        (seq, rx)
    }

    /// Drop a parked slot without answering it (timeout, or a dead connection).
    fn abandon(&self, seq: u64) {
        let mut map = self.pending.lock().unwrap_or_else(|e| e.into_inner());
        map.remove(&seq);
    }
}

/// The webview's answer to one request. Called from TS via privileged Tauri IPC,
/// which is what keeps every other local process off this end of the bridge.
#[tauri::command]
pub fn agent_result(state: tauri::State<'_, Broker>, seq: u64, payload: Value) {
    let tx = {
        let mut map = state.pending.lock().unwrap_or_else(|e| e.into_inner());
        map.remove(&seq).map(|(_, tx)| tx)
    };
    // A missing entry is normal, not an error: the request timed out, or its
    // connection dropped, and the slot was already abandoned. Saying nothing is
    // correct — the client has long since been told.
    if let Some(tx) = tx {
        let _ = tx.send(payload);
    }
}

/// Hand one request to the webview and wait for its answer.
pub(crate) async fn dispatch(app: &AppHandle, client: Option<String>, tool: String, params: Value) -> Value {
    let Some(state) = app.try_state::<Broker>() else {
        return err("bridgeUnavailable", "the agent bridge is not running");
    };
    // SINDRI_AGENT=off: nothing reaches the document through this door, not an
    // MCP client and not the in-app assistant.
    if let Some(refusal) = disabled_refusal(is_disabled(app)) {
        return refusal;
    }
    // Read ONCE: the wall below and the webview's policy must judge this request
    // by the same answer, even if the user flips the toggle mid-request.
    let writes = app
        .try_state::<AgentSettings>()
        .map(|s| s.writes.load(Ordering::SeqCst))
        .unwrap_or(false);
    // Before parking or emitting anything: a refused write leaves no slot behind
    // and the webview never sees it.
    if let Some(refusal) = write_wall(&tool, writes) {
        return refusal;
    }
    let (seq, rx) = state.park(client.clone());

    if app.emit(REQUEST_EVENT, RequestEvent { seq, tool, params, writes, client }).is_err() {
        state.abandon(seq);
        return err("bridgeUnavailable", "the app window is not accepting requests");
    }

    match tokio::time::timeout(REQUEST_TIMEOUT, rx).await {
        Ok(Ok(v)) => v,
        // The sender was dropped without sending: the webview reloaded, or the
        // app is shutting down. Distinct from a timeout and worth saying so.
        Ok(Err(_)) => {
            state.abandon(seq);
            err("bridgeUnavailable", "the app window went away mid-request")
        }
        Err(_) => {
            state.abandon(seq);
            err(
                "timedOut",
                &format!(
                    "the app did not answer within {}s — it may be mid-rebuild on a large document",
                    REQUEST_TIMEOUT.as_secs()
                ),
            )
        }
    }
}

fn err(code: &str, message: &str) -> Value {
    json!({ "ok": false, "error": { "code": code, "message": message } })
}

fn random_token() -> String {
    let mut buf = [0u8; 32];
    getrandom::getrandom(&mut buf).expect("OS CSPRNG unavailable");
    buf.iter().map(|b| format!("{b:02x}")).collect()
}

/// Compare two tokens without leaking their prefix length through timing.
///
/// The threat is thin (a local attacker who can already see the socket could
/// usually just read the handshake file), but a variable-time `==` on a secret
/// is the kind of thing that is free to get right and awkward to explain later.
fn token_eq(a: &str, b: &str) -> bool {
    let (a, b) = (a.as_bytes(), b.as_bytes());
    if a.len() != b.len() {
        return false;
    }
    a.iter().zip(b).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

/// Where the socket and handshake file live: under app-data, which is per-user
/// and not world-writable.
///
/// NOT the system temp dir, which is world-writable — an attacker who can
/// pre-create our socket path there gets to decide what the shim connects to.
///
/// The directory itself is narrowed to 0700 so no other local user can even
/// traverse to the socket. That is the barrier that does the real work; the
/// socket's own mode is belt and braces.
fn agent_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| e.to_string())?
        .join("agent");
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    #[cfg(unix)]
    if let Err(e) = restrict(&dir, 0o700) {
        // Not fatal — the token still stands — but never silent.
        eprintln!("[agent] WARNING: could not narrow {dir:?} to 0700: {e}");
    }
    Ok(dir)
}

/// The handshake file's contents. ONE builder for the Unix socket, the Windows
/// pipe and a Stop's rotation, so the three cannot drift into writing different
/// shapes: rotation must change the token and nothing else, or the shim would
/// go looking for an address that is not there.
fn handshake_body(address: &str, token: &str, pid: u32) -> Result<String, String> {
    serde_json::to_string_pretty(&json!({
        "version": 1,
        "socket": address, // the address to connect to: a socket path or a pipe name
        "token": token,
        "pid": pid,
    }))
    .map_err(|e| e.to_string())
}

/// Write the handshake file so it is NEVER briefly world-readable.
///
/// `create_new(true)` + `.mode(0o600)` sets the permissions in the same syscall
/// that creates the file. The pattern to avoid is in `tinkeratlas.rs`
/// (`write_account`): it writes at the umask, THEN chmods, and swallows the
/// chmod failure with `let _`. That leaves a window where the secret is
/// world-readable, and no signal at all when the narrowing fails.
#[cfg(unix)]
fn write_handshake(path: &PathBuf, body: &str) -> std::io::Result<()> {
    use std::io::Write;
    use std::os::unix::fs::OpenOptionsExt;
    // A leftover from a previous launch is ours to clear: the single-instance
    // plugin guarantees no other copy of the app is running.
    if path.exists() {
        std::fs::remove_file(path)?;
    }
    let mut f = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(path)?;
    f.write_all(body.as_bytes())
}

/// Windows has no mode bits; the equivalent guarantee comes from the file
/// living under the per-user AppData root, which is already ACL'd to this user.
///
/// `create_new` is kept for the part that DOES carry over: it refuses to write
/// through a file (or symlink) something else planted at this path.
#[cfg(windows)]
fn write_handshake(path: &PathBuf, body: &str) -> std::io::Result<()> {
    use std::io::Write;
    if path.exists() {
        std::fs::remove_file(path)?;
    }
    let mut f = std::fs::OpenOptions::new().write(true).create_new(true).open(path)?;
    f.write_all(body.as_bytes())
}

/// Neither Unix nor Windows: there is no bridge, so nothing to write. Here only
/// so Stop compiles everywhere `setup` does.
#[cfg(not(any(unix, windows)))]
fn write_handshake(_path: &PathBuf, _body: &str) -> std::io::Result<()> {
    Err(std::io::Error::new(std::io::ErrorKind::Unsupported, "no agent bridge on this platform"))
}

/// Start the broker. Best-effort: a failure here costs the agent bridge, not the
/// app.
///
/// `catch_unwind` because that sentence was once FALSE. `setup` panicked on
/// launch (a tokio bind with no reactor) and took the whole app down with it —
/// a dead window, from an optional feature. The panic itself is fixed, but the
/// guarantee is what this function advertises, so it is enforced here rather
/// than left to every future line inside `setup` being careful.
pub fn start(app: &AppHandle) {
    let disabled = disabled_by(std::env::var_os(DISABLE_ENV).as_deref());
    app.manage(load_settings(app, disabled));
    // Managed always (agent_result names it), but with the bridge off `dispatch`
    // refuses before parking anything, the in-app assistant's calls included.
    app.manage(Broker::new());
    if disabled {
        // No AgentIpc is managed, so Stop's rotation finds none, and dispatch
        // refuses by the setting (agentDisabled).
        if let Ok(dir) = app.path().app_data_dir() {
            clear_stale_in(&dir.join("agent"));
        }
        println!("[agent] agent access is off on this machine ({DISABLE_ENV}=off): no bridge, no handshake");
        return;
    }
    let handle = app.clone();
    let outcome = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| setup(&handle)));
    match outcome {
        Ok(Ok(path)) => println!("[agent] bridge ready — handshake at {}", path.display()),
        Ok(Err(e)) => eprintln!("[agent] bridge unavailable: {e}"),
        Err(_) => eprintln!("[agent] bridge PANICKED during setup; the app continues without it"),
    }
}

/// The longest path a Unix socket can be bound at: `sun_path` holds 108 bytes
/// on Linux and 104 on macOS, the last one a NUL.
#[cfg(all(unix, target_os = "macos"))]
const SUN_PATH_MAX: usize = 103;
#[cfg(all(unix, not(target_os = "macos")))]
const SUN_PATH_MAX: usize = 107;

/// Where to bind the socket: beside the handshake in `dir`, or, when that path
/// is too long for a Unix socket (a deep `XDG_DATA_HOME`, a long macOS user
/// name), in `private`, the per-user runtime folder, named for this process.
/// The handshake says where it went, so the shim needs to know nothing.
///
/// A fallback that other users can reach is refused rather than used: that is
/// the world-writable /tmp this module avoids (see agent_dir), and the token
/// would be the only barrier left.
#[cfg(unix)]
fn socket_path(dir: &Path, private: Option<&Path>, pid: u32) -> Result<PathBuf, String> {
    let beside = dir.join("sock");
    if beside.as_os_str().len() <= SUN_PATH_MAX {
        return Ok(beside);
    }
    let too_long = format!(
        "{beside:?} is too long for a Unix socket ({} bytes, at most {SUN_PATH_MAX})",
        beside.as_os_str().len()
    );
    let Some(run) = private else {
        return Err(format!("{too_long}, and there is no private runtime folder to use instead"));
    };
    let fallback = run.join(format!("sindricad-agent-{pid}.sock"));
    if fallback.as_os_str().len() > SUN_PATH_MAX {
        return Err(format!("{too_long}, and so is {fallback:?}"));
    }
    use std::os::unix::fs::PermissionsExt;
    let mode = std::fs::metadata(run).map_err(|e| format!("{too_long}; {run:?}: {e}"))?.permissions().mode();
    if mode & 0o077 != 0 {
        return Err(format!("{too_long}, and {run:?} is open to other users (mode {:o})", mode & 0o777));
    }
    Ok(fallback)
}

/// The per-user folder a too-long socket path falls back to: `$XDG_RUNTIME_DIR`
/// on Linux (0700 by the spec), the per-user `$TMPDIR` on macOS (under
/// /var/folders, 0700). socket_path checks the mode either way.
#[cfg(unix)]
fn private_runtime_dir() -> Option<PathBuf> {
    if cfg!(target_os = "macos") {
        return Some(std::env::temp_dir());
    }
    std::env::var_os("XDG_RUNTIME_DIR").filter(|v| !v.is_empty()).map(PathBuf::from)
}

#[cfg(unix)]
fn setup(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = agent_dir(app)?;
    let sock = socket_path(&dir, private_runtime_dir().as_deref(), std::process::id())?;
    let handshake = dir.join("handshake.json");
    let token = random_token();
    let address = sock.to_string_lossy().into_owned();

    let body = handshake_body(&address, &token, std::process::id())?;
    write_handshake(&handshake, &body).map_err(|e| format!("handshake {handshake:?}: {e}"))?;

    app.manage(AgentIpc {
        token: Mutex::new(token),
        handshake: handshake.clone(),
        address,
        socket: Some(sock.clone()),
    });

    // BIND INSIDE THE RUNTIME, not here. `tauri::Builder::setup` runs before the
    // async runtime is entered on this thread, and `tokio::net::UnixListener::bind`
    // does not return an error there — it PANICS with "there is no reactor
    // running", which took the whole app down on launch while `cargo check`,
    // `cargo test` and the CI gate all stayed green. Nothing but starting the app
    // catches that.
    let app2 = app.clone();
    let hs = handshake.clone();
    tauri::async_runtime::spawn(async move {
        // A socket file always outlives the process that made it (there is no
        // unlink-on-close), and bind fails on an existing path.
        let _ = std::fs::remove_file(&sock);
        let listener = match tokio::net::UnixListener::bind(&sock) {
            Ok(l) => l,
            Err(e) => {
                eprintln!("[agent] cannot bind {sock:?}: {e} — bridge unavailable");
                // Take the handshake back down. Leaving it would advertise a
                // bridge that is not there, and the shim would report a
                // connection failure instead of "the app is not running".
                let _ = std::fs::remove_file(&hs);
                return;
            }
        };
        // The socket lands at the umask (0755 was observed), which lets any
        // local user CONNECT and spend the token check. The directory is 0700 so
        // they cannot traverse to it anyway; this narrows the socket itself as
        // well, and is checked rather than swallowed — a silent failure here is
        // the whole tinkeratlas.rs mistake in a different place.
        if let Err(e) = restrict(&sock, 0o600) {
            eprintln!("[agent] WARNING: could not narrow {sock:?}: {e} — the token is now the only barrier");
        }
        println!("[agent] bridge listening on {}", sock.display());
        loop {
            match listener.accept().await {
                Ok((stream, _)) => {
                    let app3 = app2.clone();
                    tauri::async_runtime::spawn(async move { serve(app3, stream).await });
                }
                Err(e) => {
                    eprintln!("[agent] accept failed, bridge stopping: {e}");
                    return;
                }
            }
        }
    });
    Ok(handshake)
}

/// chmod, reported rather than ignored.
#[cfg(unix)]
fn restrict(path: &std::path::Path, mode: u32) -> std::io::Result<()> {
    use std::os::unix::fs::PermissionsExt;
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(mode))
}

/// One connection: newline-delimited JSON in, newline-delimited JSON out.
///
/// Generic over the stream so the Unix socket and the Windows named pipe share
/// it. Only the transport differs between platforms; none of the protocol,
/// the auth, or the dispatch does, and duplicating this per platform is how the
/// two halves drift.
///
/// Requests on a single connection are served CONCURRENTLY rather than in
/// lockstep — each reply carries the client's own `id`, so a slow `geom.measure`
/// must not block a `build.status` behind it.
async fn serve<S>(app: AppHandle, stream: S)
where
    S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Send + 'static,
{
    use tokio::io::{AsyncBufReadExt, BufReader};

    let (read_half, write_half) = tokio::io::split(stream);
    let mut lines = BufReader::new(read_half).lines();
    // Shared because concurrent replies interleave on one stream; the lock is
    // held only for the length of a single `write_all`, so a whole line is
    // never split by another task.
    let out = std::sync::Arc::new(tokio::sync::Mutex::new(write_half));

    loop {
        let line = match lines.next_line().await {
            Ok(Some(l)) => l,
            Ok(None) => return, // client hung up
            Err(e) => {
                eprintln!("[agent] read failed: {e}");
                return;
            }
        };
        if line.trim().is_empty() {
            continue;
        }
        if line.len() > MAX_REQUEST_BYTES {
            let _ = write_line(&out, &json!({
                "id": Value::Null, "ok": false,
                "error": { "code": "badRequest", "message": "request too large" }
            })).await;
            return; // the stream framing is no longer trustworthy
        }

        let req: WireRequest = match serde_json::from_str(&line) {
            Ok(r) => r,
            Err(e) => {
                let _ = write_line(&out, &json!({
                    "id": Value::Null, "ok": false,
                    "error": { "code": "badRequest", "message": format!("not a request: {e}") }
                })).await;
                continue;
            }
        };

        // The CURRENT token, every line: after a Stop the old one is refused
        // even on a connection that authenticated with it a moment ago.
        let authed = app
            .try_state::<AgentIpc>()
            .map(|s| token_eq(&s.token.lock().unwrap_or_else(|e| e.into_inner()), &req.token))
            .unwrap_or(false);
        if !authed {
            // Say nothing about WHY beyond "bad token", and close. An
            // authentication failure is not a place to be helpful.
            let _ = write_line(&out, &json!({
                "id": req.id, "ok": false,
                "error": { "code": "unauthorized", "message": "bad token" }
            })).await;
            return;
        }

        let app2 = app.clone();
        let out2 = out.clone();
        let client = clean_client(req.client.as_deref());
        tauri::async_runtime::spawn(async move {
            let mut reply = dispatch(&app2, client, req.tool, req.params).await;
            // The frontend answers with the body only; the envelope is ours, and
            // the client's id goes back untouched.
            if let Some(obj) = reply.as_object_mut() {
                obj.insert("id".into(), req.id);
            }
            let _ = write_line(&out2, &reply).await;
        });
    }
}

async fn write_line<W>(out: &std::sync::Arc<tokio::sync::Mutex<W>>, v: &Value) -> std::io::Result<()>
where
    W: tokio::io::AsyncWrite + Unpin,
{
    use tokio::io::AsyncWriteExt;
    let mut buf = serde_json::to_vec(v).unwrap_or_else(|_| b"{\"ok\":false}".to_vec());
    buf.push(b'\n');
    let mut w = out.lock().await;
    w.write_all(&buf).await
}

// --- Windows ------------------------------------------------------------------
// Only the TRANSPORT differs. `serve` above is generic over the stream, so the
// protocol, the auth and the dispatch are literally the same code on both
// platforms rather than two implementations that drift.
#[cfg(windows)]
fn setup(app: &AppHandle) -> Result<PathBuf, String> {
    use tokio::net::windows::named_pipe::ServerOptions;

    let dir = agent_dir(app)?;
    let handshake = dir.join("handshake.json");
    let token = random_token();
    // A per-launch name, so a stale pipe from a crashed instance can never be
    // mistaken for this one. Unlike a Unix socket there is no file to unlink:
    // a named pipe disappears with its last handle.
    //
    // Built from the token at launch and NEVER rebuilt: a Stop rotates the token
    // but keeps this name (AgentIpc.address), because the pipe already exists
    // under it and the handshake goes on pointing at it.
    let pipe = format!(r"\\.\pipe\sindricad-agent-{}-{}", std::process::id(), &token[..16]);

    let body = handshake_body(&pipe, &token, std::process::id())?;
    write_handshake(&handshake, &body).map_err(|e| format!("handshake {handshake:?}: {e}"))?;

    // Built before anything is advertised: without it the pipe would get the
    // default DACL, which is broader than the Unix socket's 0600.
    let mut security = pipe_security::PipeSecurity::for_current_user()
        .map_err(|e| format!("cannot restrict the agent pipe to this user: {e}"))?;

    app.manage(AgentIpc {
        token: Mutex::new(token),
        handshake: handshake.clone(),
        address: pipe.clone(),
        socket: None,
    });

    let app2 = app.clone();
    let hs = handshake.clone();
    tauri::async_runtime::spawn(async move {
        // `first_pipe_instance` makes creation FAIL if something already owns
        // this name, rather than quietly joining it — which is the Windows
        // shape of the squatting attack the Unix side avoids by not using
        // world-writable /tmp. Every instance carries the user-only DACL.
        let first = ServerOptions::new().first_pipe_instance(true).reject_remote_clients(true).clone();
        // SAFETY: the attributes and the descriptor they point at are owned by
        // `security`, which lives for this whole task.
        let mut server = match unsafe { first.create_with_security_attributes_raw(&pipe, security.as_raw()) } {
            Ok(s) => s,
            Err(e) => {
                eprintln!("[agent] cannot create {pipe}: {e} — bridge unavailable");
                let _ = std::fs::remove_file(&hs);
                return;
            }
        };
        println!("[agent] bridge listening on {pipe}");
        loop {
            if let Err(e) = server.connect().await {
                eprintln!("[agent] accept failed, bridge stopping: {e}");
                return;
            }
            // The connected instance becomes this client's stream, so the NEXT
            // instance has to be created before serving it — otherwise the
            // pipe name has no listener and the next client is refused. This is
            // the shape that differs from an accept() loop, and getting it
            // wrong means only one client ever connects.
            let connected = server;
            let next = ServerOptions::new().reject_remote_clients(true).clone();
            // SAFETY: as for the first instance, `security` outlives the call.
            server = match unsafe { next.create_with_security_attributes_raw(&pipe, security.as_raw()) } {
                Ok(s) => s,
                Err(e) => {
                    eprintln!("[agent] cannot re-arm {pipe}: {e} — bridge stopping");
                    let app3 = app2.clone();
                    tauri::async_runtime::spawn(async move { serve(app3, connected).await });
                    return;
                }
            };
            let app3 = app2.clone();
            tauri::async_runtime::spawn(async move { serve(app3, connected).await });
        }
    });
    Ok(handshake)
}

/// The DACL of the agent pipe in SDDL: protected (no inherited entries) and one
/// entry, full access for `user_sid`, so only this user's processes can open it,
/// the Windows shape of the socket's 0600 in a 0700 folder. None for anything
/// that is not a plain SID string, which would otherwise be spliced into the
/// descriptor as more entries.
#[cfg_attr(not(windows), allow(dead_code))]
fn pipe_sddl(user_sid: &str) -> Option<String> {
    let tail = user_sid.strip_prefix("S-1-")?;
    if tail.is_empty() || !tail.chars().all(|c| c.is_ascii_digit() || c == '-') {
        return None;
    }
    Some(format!("D:P(A;;GA;;;{user_sid})"))
}

#[cfg(windows)]
mod pipe_security {
    use std::ffi::c_void;
    use windows::core::{PCWSTR, PWSTR};
    use windows::Win32::Foundation::{CloseHandle, LocalFree, HANDLE, HLOCAL};
    use windows::Win32::Security::Authorization::{
        ConvertSidToStringSidW, ConvertStringSecurityDescriptorToSecurityDescriptorW, SDDL_REVISION_1,
    };
    use windows::Win32::Security::{GetTokenInformation, TokenUser, PSECURITY_DESCRIPTOR, SECURITY_ATTRIBUTES, TOKEN_QUERY, TOKEN_USER};
    use windows::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};

    /// A security descriptor admitting only the current user, and the
    /// SECURITY_ATTRIBUTES that hand it to CreateNamedPipe. Boxed so the pointer
    /// given out stays put; the descriptor is freed on drop.
    pub struct PipeSecurity {
        descriptor: PSECURITY_DESCRIPTOR,
        attributes: Box<SECURITY_ATTRIBUTES>,
    }

    // SAFETY: both are plain heap blocks owned by this value and only read by
    // CreateNamedPipe; nothing else holds them.
    unsafe impl Send for PipeSecurity {}

    impl PipeSecurity {
        pub fn for_current_user() -> Result<Self, String> {
            let sid = current_user_sid()?;
            let sddl = super::pipe_sddl(&sid).ok_or_else(|| format!("unexpected SID {sid:?}"))?;
            let wide: Vec<u16> = sddl.encode_utf16().chain(Some(0)).collect();
            let mut descriptor = PSECURITY_DESCRIPTOR::default();
            // SAFETY: `wide` is NUL-terminated and outlives the call.
            unsafe {
                ConvertStringSecurityDescriptorToSecurityDescriptorW(
                    PCWSTR(wide.as_ptr()),
                    SDDL_REVISION_1,
                    &mut descriptor,
                    None,
                )
            }
            .map_err(|e| e.to_string())?;
            let attributes = Box::new(SECURITY_ATTRIBUTES {
                nLength: std::mem::size_of::<SECURITY_ATTRIBUTES>() as u32,
                lpSecurityDescriptor: descriptor.0,
                bInheritHandle: false.into(),
            });
            Ok(Self { descriptor, attributes })
        }

        pub fn as_raw(&mut self) -> *mut c_void {
            &mut *self.attributes as *mut SECURITY_ATTRIBUTES as *mut c_void
        }
    }

    impl Drop for PipeSecurity {
        fn drop(&mut self) {
            // SAFETY: allocated by ConvertStringSecurityDescriptorToSecurityDescriptorW.
            unsafe {
                let _ = LocalFree(HLOCAL(self.descriptor.0));
            }
        }
    }

    /// This process's user as a SID string ("S-1-5-21-…").
    fn current_user_sid() -> Result<String, String> {
        // SAFETY: every out-pointer is a live local; the token handle is
        // closed on every path; the SID string is freed after it is copied.
        unsafe {
            let mut token = HANDLE::default();
            OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token).map_err(|e| e.to_string())?;
            let mut len = 0u32;
            let _ = GetTokenInformation(token, TokenUser, None, 0, &mut len);
            // u64s, so the TOKEN_USER read out of it is aligned
            let mut buf = vec![0u64; (len as usize).div_ceil(8)];
            let got = GetTokenInformation(token, TokenUser, Some(buf.as_mut_ptr().cast()), len, &mut len);
            let _ = CloseHandle(token);
            got.map_err(|e| e.to_string())?;
            let user = &*(buf.as_ptr() as *const TOKEN_USER);
            let mut text = PWSTR::null();
            ConvertSidToStringSidW(user.User.Sid, &mut text).map_err(|e| e.to_string())?;
            let sid = text.to_string().map_err(|e| e.to_string());
            let _ = LocalFree(HLOCAL(text.0.cast()));
            sid
        }
    }
}

// Neither Unix nor Windows: nothing to do, and the app runs exactly as before.
#[cfg(not(any(unix, windows)))]
fn setup(_app: &AppHandle) -> Result<PathBuf, String> {
    Err("the agent bridge has no transport on this platform".into())
}

/// Remove the handshake file on exit. The socket goes too — a stale one would
/// make the next launch's shim connect to nothing.
pub fn shutdown(app: &AppHandle) {
    if let Some(state) = app.try_state::<AgentIpc>() {
        let _ = std::fs::remove_file(&state.handshake);
        if let Some(sock) = &state.socket {
            let _ = std::fs::remove_file(sock);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn token_eq_matches_only_identical_tokens() {
        assert!(token_eq("abc", "abc"));
        assert!(!token_eq("abc", "abd"));
        assert!(!token_eq("abc", "ab")); // length differs
        assert!(!token_eq("", "a"));
        assert!(token_eq("", ""));
    }

    #[test]
    fn a_token_is_long_and_not_repeated() {
        let a = random_token();
        let b = random_token();
        assert_eq!(a.len(), 64, "32 bytes hex-encoded");
        assert_ne!(a, b, "two launches must not share a token");
        assert!(a.chars().all(|c| c.is_ascii_hexdigit()));
    }

    // --- "Let AI agents edit documents" -----------------------------------

    #[test]
    fn agent_writes_are_off_unless_the_file_says_on() {
        assert!(!writes_enabled_in(None), "no file: off");
        assert!(!writes_enabled_in(Some("")), "empty: off");
        assert!(!writes_enabled_in(Some("not json")), "garbage: off, never on by accident");
        assert!(!writes_enabled_in(Some("{}")), "no key: off");
        assert!(!writes_enabled_in(Some(r#"{"writesEnabled": "yes"}"#)), "wrong type: off");
        assert!(!writes_enabled_in(Some(r#"{"writesEnabled": false}"#)));
        assert!(writes_enabled_in(Some(r#"{"writesEnabled": true}"#)));
    }

    #[test]
    fn the_toggle_survives_a_restart_and_keeps_other_keys() {
        let dir = std::env::temp_dir().join(format!("sindri-agent-settings-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("settings.json");
        std::fs::write(&path, r#"{"future": 7}"#).unwrap();

        save_writes_enabled(&path, true).unwrap();
        let text = std::fs::read_to_string(&path).unwrap();
        assert!(writes_enabled_in(Some(&text)));
        assert_eq!(serde_json::from_str::<Value>(&text).unwrap()["future"], 7, "a key a newer build wrote is kept");
        save_writes_enabled(&path, false).unwrap();
        assert!(!writes_enabled_in(std::fs::read_to_string(&path).ok().as_deref()));

        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn a_request_carries_the_toggle_to_the_webview() {
        let ev = RequestEvent { seq: 3, tool: "build.status".into(), params: json!({}), writes: false, client: None };
        assert_eq!(serde_json::to_value(&ev).unwrap()["writes"], false);
    }

    #[test]
    fn a_request_carries_the_client_to_the_webview() {
        let ev = RequestEvent {
            seq: 4,
            tool: "doc.apply".into(),
            params: json!({}),
            writes: true,
            client: Some("Claude Code".into()),
        };
        assert_eq!(serde_json::to_value(&ev).unwrap()["client"], "Claude Code");
        let anon = RequestEvent { client: None, ..ev };
        assert_eq!(serde_json::to_value(&anon).unwrap()["client"], Value::Null);
    }

    #[test]
    fn the_wire_request_reads_an_optional_client() {
        let with: WireRequest =
            serde_json::from_str(r#"{"token":"t","id":1,"tool":"doc.read","client":"opencode"}"#).unwrap();
        assert_eq!(with.client.as_deref(), Some("opencode"));
        // an older shim sends no client at all, and must keep working
        let without: WireRequest = serde_json::from_str(r#"{"token":"t","id":1,"tool":"doc.read"}"#).unwrap();
        assert_eq!(without.client, None);
    }

    // --- client name -----------------------------------------------------------

    #[test]
    fn a_client_name_loses_controls_and_bidi_tricks() {
        assert_eq!(clean_client(Some("Claude Code")).as_deref(), Some("Claude Code"));
        // controls go; a tab or newline is whitespace and collapses with its neighbours
        assert_eq!(clean_client(Some("  Claude\t\n Code\u{0}\u{7}\u{1b}[31m ")).as_deref(), Some("Claude Code[31m"));
        // DEL and the C1 range go too; NEL (U+0085) is a line break, so a space
        assert_eq!(clean_client(Some("a\u{7f}b\u{85}c\u{9f}d")).as_deref(), Some("ab cd"));
        // a right-to-left override would make the badge read backwards ("edoC")
        assert_eq!(clean_client(Some("\u{202e}edoC\u{202c}")).as_deref(), Some("edoC"));
        assert_eq!(
            clean_client(Some("x\u{200b}\u{200d}\u{200f}\u{2066}\u{2069}\u{feff}\u{ad}\u{e0041}y")).as_deref(),
            Some("xy")
        );
    }

    #[test]
    fn a_client_name_is_capped_by_characters_not_bytes() {
        let long = "é".repeat(100); // 2 bytes each: a byte cap would cut a char in half
        let got = clean_client(Some(&long)).unwrap();
        assert_eq!(got.chars().count(), 64);
        // and a cut that lands on a space does not leave it trailing
        let spaced = format!("{} tail", "a".repeat(63));
        assert_eq!(clean_client(Some(&spaced)).unwrap(), "a".repeat(63));
    }

    #[test]
    fn a_stop_answers_mcp_requests_and_leaves_the_assistants_in_flight_call_alone() {
        let b = Broker::new();
        let (_, mut mcp_rx) = b.park(Some("Claude Code".into()));
        let (_, mut anon_rx) = b.park(None);
        let (seq, mut assistant_rx) = b.park(Some(crate::assistant::CLIENT.into()));
        for tx in b.drain_for_stop() {
            let _ = tx.send(err("stopped", "x"));
        }
        assert!(mcp_rx.try_recv().is_ok());
        assert!(anon_rx.try_recv().is_ok());
        assert!(assistant_rx.try_recv().is_err(), "still waiting for the webview's real answer");
        // ... which still arrives
        let tx = b.pending.lock().unwrap().remove(&seq).map(|(_, tx)| tx).unwrap();
        tx.send(json!({"ok": true})).unwrap();
        assert_eq!(assistant_rx.try_recv().unwrap(), json!({"ok": true}));
    }

    #[test]
    fn an_mcp_client_cannot_take_the_assistants_name() {
        assert_eq!(clean_client(Some("Assistant")).as_deref(), Some("Assistant (MCP)"));
        assert_eq!(clean_client(Some(" assistant ")).as_deref(), Some("assistant (MCP)"));
        assert_eq!(clean_client(Some("Assistant 2")).as_deref(), Some("Assistant 2"));
        // look-alike letters do not get round it
        assert_eq!(clean_client(Some("\u{0410}ssistant")).as_deref(), Some("\u{0410}ssistant (MCP)"));
        assert_eq!(clean_client(Some("\u{FF21}ssist\u{0430}nt")).as_deref(), Some("\u{FF21}ssist\u{0430}nt (MCP)"));
        assert_eq!(clean_client(Some("Claude Code")).as_deref(), Some("Claude Code"));
    }

    #[test]
    fn an_empty_client_name_is_no_client() {
        assert_eq!(clean_client(None), None);
        assert_eq!(clean_client(Some("")), None);
        assert_eq!(clean_client(Some(" \t\n ")), None);
        assert_eq!(clean_client(Some("\u{202e}\u{200b}\u{0}")), None);
    }

    // --- the write-name wall ---------------------------------------------------

    #[test]
    fn every_write_tool_is_refused_while_edits_are_off() {
        for tool in WRITE_TOOLS {
            let refusal = write_wall(tool, false).unwrap_or_else(|| panic!("{tool} got through with edits off"));
            assert_eq!(refusal["ok"], false);
            assert_eq!(refusal["error"]["code"], "writesDisabled", "{tool}");
            let msg = refusal["error"]["message"].as_str().unwrap();
            assert!(msg.contains("Let AI agents edit documents"), "{msg}");
        }
        for tool in ["doc.apply", "doc.undo", "doc.redo", "approval.wait", "doc.save", "doc.export"] {
            assert!(WRITE_TOOLS.contains(&tool), "{tool} must be on the wall");
        }
    }

    #[test]
    fn write_tools_pass_the_wall_while_edits_are_on() {
        for tool in WRITE_TOOLS {
            assert!(write_wall(tool, true).is_none(), "{tool}");
        }
    }

    #[test]
    fn a_read_tool_is_never_refused_by_the_wall() {
        for tool in ["doc.read", "geom.query", "geom.measure", "build.status", "sindri.schema", "agent.tools"] {
            assert!(write_wall(tool, false).is_none(), "{tool}");
            assert!(write_wall(tool, true).is_none(), "{tool}");
        }
    }

    // --- handshake body --------------------------------------------------------

    #[test]
    fn rotating_the_token_changes_only_the_token() {
        let a: Value = serde_json::from_str(&handshake_body("/run/x/sock", "aaaa", 4242).unwrap()).unwrap();
        let b: Value = serde_json::from_str(&handshake_body("/run/x/sock", "bbbb", 4242).unwrap()).unwrap();
        assert_eq!(a["token"], "aaaa");
        assert_eq!(b["token"], "bbbb");
        assert_eq!(a["socket"], "/run/x/sock");
        assert_eq!(a["pid"], 4242);
        assert_eq!(a["version"], 1);
        let (mut a, mut b) = (a, b);
        a.as_object_mut().unwrap().remove("token");
        b.as_object_mut().unwrap().remove("token");
        assert_eq!(a, b, "anything but the token moved");
    }

    // --- audit log -------------------------------------------------------------

    fn audit_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("sindri-agent-audit-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn with_the_bridge_off_dispatch_refuses_every_client_by_name() {
        let r = disabled_refusal(true).unwrap();
        assert_eq!(r["error"]["code"], "agentDisabled");
        assert!(r["error"]["message"].as_str().unwrap().contains("SINDRI_AGENT=off"));
        assert!(disabled_refusal(false).is_none());
    }

    #[test]
    fn sindri_agent_off_and_its_synonyms_disable_the_bridge() {
        use std::ffi::OsStr;
        for v in ["off", "OFF", " Off ", "0", "false", "no", "disabled"] {
            assert!(disabled_by(Some(OsStr::new(v))), "{v:?} should disable");
        }
        for v in ["", "on", "1", "true", "offline", "of"] {
            assert!(!disabled_by(Some(OsStr::new(v))), "{v:?} should not disable");
        }
        assert!(!disabled_by(None), "unset leaves the bridge on");
    }

    #[cfg(unix)]
    #[test]
    fn with_the_bridge_off_a_stale_handshake_and_socket_are_taken_down() {
        let dir = audit_dir("stale");
        let run = audit_dir("stale-run");
        // an earlier launch that fell back to the runtime folder, and one beside
        let fallback = run.join("sindricad-agent-4242.sock");
        std::fs::write(&fallback, b"").unwrap();
        std::fs::write(dir.join("sock"), b"").unwrap();
        let body = handshake_body(fallback.to_str().unwrap(), "t", 4242).unwrap();
        std::fs::write(dir.join("handshake.json"), body).unwrap();
        std::fs::write(dir.join("settings.json"), r#"{"writesEnabled": true}"#).unwrap();
        clear_stale_in(&dir);
        assert!(!dir.join("handshake.json").exists());
        assert!(!dir.join("sock").exists());
        assert!(!fallback.exists());
        assert!(dir.join("settings.json").exists(), "the user's toggle is kept for when the variable goes");
    }

    #[cfg(unix)]
    #[test]
    fn a_handshake_cannot_make_the_cleanup_delete_a_file_that_is_not_ours() {
        let dir = audit_dir("stale-evil");
        let victim = dir.join("precious.txt");
        std::fs::write(&victim, b"keep").unwrap();
        let body = handshake_body(victim.to_str().unwrap(), "t", 1).unwrap();
        std::fs::write(dir.join("handshake.json"), body).unwrap();
        clear_stale_in(&dir);
        assert!(victim.exists(), "a path read from the handshake is not trusted to name what is deleted");
        assert!(!dir.join("handshake.json").exists());
    }

    #[test]
    fn clearing_a_folder_that_does_not_exist_creates_nothing() {
        let dir = std::env::temp_dir().join(format!("sindri-agent-absent-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        clear_stale_in(&dir);
        assert!(!dir.exists());
    }

    #[test]
    fn an_audit_record_is_one_compact_line() {
        let dir = audit_dir("lines");
        append_audit(&dir, &json!({ "tool": "doc.apply", "result": "ok" })).unwrap();
        append_audit(&dir, &json!({ "tool": "doc.undo", "result": "ok" })).unwrap();
        let text = std::fs::read_to_string(dir.join("audit.jsonl")).unwrap();
        let lines: Vec<&str> = text.lines().collect();
        assert_eq!(lines.len(), 2, "{text}");
        assert_eq!(serde_json::from_str::<Value>(lines[1]).unwrap()["tool"], "doc.undo");
        assert!(!lines[0].contains(": "), "compact, not pretty: {}", lines[0]);
        std::fs::remove_dir_all(&dir).ok();
    }

    #[cfg(unix)]
    #[test]
    fn the_audit_log_is_owner_only_and_a_loose_one_is_narrowed() {
        use std::os::unix::fs::PermissionsExt;
        let dir = audit_dir("mode");
        let path = dir.join("audit.jsonl");
        append_audit(&dir, &json!({ "tool": "doc.apply" })).unwrap();
        let mode = std::fs::metadata(&path).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600, "created at {mode:o}");

        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o644)).unwrap();
        append_audit(&dir, &json!({ "tool": "doc.undo" })).unwrap();
        let mode = std::fs::metadata(&path).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600, "a 0644 log must be narrowed, got {mode:o}");
        assert_eq!(std::fs::read_to_string(&path).unwrap().lines().count(), 2, "and nothing lost");
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn the_audit_log_rotates_past_5_mib_and_keeps_one_older_generation() {
        let dir = audit_dir("rotate");
        let path = dir.join("audit.jsonl");
        let big = vec![b'x'; (MAX_AUDIT_BYTES + 1) as usize];

        // at exactly the limit nothing rotates
        std::fs::write(&path, &big[..MAX_AUDIT_BYTES as usize]).unwrap();
        append_audit(&dir, &json!({ "n": 0 })).unwrap();
        assert!(!dir.join("audit.1.jsonl").exists(), "rotated at the limit, not past it");

        std::fs::write(&path, &big).unwrap();
        append_audit(&dir, &json!({ "n": 1 })).unwrap();
        assert_eq!(std::fs::metadata(dir.join("audit.1.jsonl")).unwrap().len(), big.len() as u64);
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "{\"n\":1}\n");

        // a second rotation replaces the older generation rather than adding one
        std::fs::write(&path, &big).unwrap();
        append_audit(&dir, &json!({ "n": 2 })).unwrap();
        let mut names: Vec<String> =
            std::fs::read_dir(&dir).unwrap().map(|e| e.unwrap().file_name().to_string_lossy().into_owned()).collect();
        names.sort();
        assert_eq!(names, ["audit.1.jsonl", "audit.jsonl"]);
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "{\"n\":2}\n");
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn an_oversized_audit_record_is_refused_and_nothing_is_written() {
        let dir = audit_dir("oversize");
        let huge = json!({ "tool": "doc.apply", "pad": "y".repeat(MAX_AUDIT_LINE) });
        let e = append_audit(&dir, &huge).unwrap_err();
        assert!(e.contains("too large"), "{e}");
        assert!(!dir.join("audit.jsonl").exists(), "a refused record must not create the log");

        // and one that fits exactly is written
        let pad = MAX_AUDIT_LINE - r#"{"p":""}"#.len();
        append_audit(&dir, &json!({ "p": "z".repeat(pad) })).unwrap();
        let len = std::fs::metadata(dir.join("audit.jsonl")).unwrap().len();
        assert_eq!(len as usize, MAX_AUDIT_LINE + 1, "the line plus its newline");
        std::fs::remove_dir_all(&dir).ok();
    }

    // --- socket path ---------------------------------------------------------

    #[cfg(unix)]
    #[test]
    fn a_short_app_data_path_keeps_the_socket_beside_the_handshake() {
        let dir = std::path::Path::new("/home/u/.local/share/dev.sindricad.app/agent");
        assert_eq!(socket_path(dir, None, 42).unwrap(), dir.join("sock"));
    }

    #[cfg(unix)]
    #[test]
    fn a_path_too_long_for_a_unix_socket_falls_back_to_the_private_runtime_dir() {
        let deep = std::path::PathBuf::from("/tmp/".to_string() + &"d".repeat(120)).join("agent");
        assert!(deep.join("sock").as_os_str().len() > SUN_PATH_MAX);
        let run = std::env::temp_dir().join(format!("sindri-agent-run-{}", std::process::id()));
        std::fs::create_dir_all(&run).unwrap();
        restrict(&run, 0o700).unwrap();
        assert_eq!(socket_path(&deep, Some(&run), 42).unwrap(), run.join("sindricad-agent-42.sock"));

        // a fallback anyone else can reach is no better than /tmp: refused
        restrict(&run, 0o755).unwrap();
        let e = socket_path(&deep, Some(&run), 42).unwrap_err();
        assert!(e.contains("too long"), "{e}");

        // and with no fallback at all it says why, rather than failing to bind
        assert!(socket_path(&deep, None, 42).unwrap_err().contains("too long"));
        std::fs::remove_dir_all(&run).ok();
    }

    // --- Windows pipe DACL -----------------------------------------------------

    #[test]
    fn the_pipe_dacl_admits_only_the_user_sid() {
        let sid = "S-1-5-21-3623811015-3361044348-30300820-1013";
        assert_eq!(pipe_sddl(sid).unwrap(), format!("D:P(A;;GA;;;{sid})"));
        // anything but a SID would be spliced into the descriptor: refused
        assert!(pipe_sddl("S-1-5-21)(A;;GA;;;WD").is_none());
        assert!(pipe_sddl("WD").is_none());
        assert!(pipe_sddl("").is_none());
    }

    /// The property the whole handshake rests on: the secret is never briefly
    /// world-readable. Asserted on the real filesystem, because the bug this
    /// prevents is a permissions window, not a code shape.
    #[cfg(unix)]
    #[test]
    fn the_handshake_file_is_never_group_or_world_readable() {
        use std::os::unix::fs::PermissionsExt;
        let dir = std::env::temp_dir().join(format!("sindri-agent-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("handshake.json");

        write_handshake(&path, "{\"token\":\"secret\"}").unwrap();
        let mode = std::fs::metadata(&path).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600, "handshake must be owner-only, got {mode:o}");

        // ...and writing over a leftover from a previous launch still lands at
        // 0600 rather than inheriting the old file's mode.
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o644)).unwrap();
        write_handshake(&path, "{\"token\":\"secret2\"}").unwrap();
        let mode = std::fs::metadata(&path).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600, "a stale world-readable file must not survive, got {mode:o}");

        std::fs::remove_dir_all(&dir).ok();
    }
}
