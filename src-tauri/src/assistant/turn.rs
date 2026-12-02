//! One assistant turn: request, stream, run the tools the model asked for,
//! append, repeat until the model is done, a cap is hit, or the user stops it.
//!
//! The tools run through the SAME door as an MCP client's (`ToolRunner`, which
//! in the app is agent_ipc::dispatch with client "Assistant"), one at a time:
//! writes are transactions on one document, and approvals, the write toggle,
//! the user-busy check and the audit log all apply unchanged.
//!
//! The history is append-only and only COMPLETE replies are appended:
//! - a reply cut off by Stop, a network failure or a provider error is never
//!   appended (half a reply, or a thinking block without its signature, would
//!   make every later request invalid);
//! - a refusal is never appended (the reference: discard the partial);
//! - every tool call in an appended reply gets exactly one result, also the
//!   ones that did not run (Stop, a cap, a cut-off reply), so the next request
//!   is always well-formed;
//! - a tool result is capped (16 KB) BEFORE it is appended, never trimmed later.
//!
//! Stop drops the stream at once. A tool call already running finishes (a
//! doc_apply is atomic; aborting mid-commit is not a thing), and so does an
//! approval it is waiting on, which the panel answers Deny.

use std::future::Future;
use std::pin::Pin;
use std::time::Duration;

use serde::Serialize;
use serde_json::{json, Value};
use tokio::sync::watch;

use super::pricing::Pricing;
use super::sse::SseDecoder;
use super::wire::*;

/// Plan 5.4: what one tool result may put into the model's context.
pub const MAX_RESULT_BYTES: usize = 16 * 1024;
/// The provider went quiet this long mid-stream: give up on the reply.
pub const IDLE_TIMEOUT: Duration = Duration::from_secs(300);
/// `pause_turn` resumes at most this many times in one turn.
const MAX_CONTINUATIONS: u32 = 5;
/// Retries of a request the provider was too busy for, before any output.
const MAX_RETRIES: u32 = 2;

pub type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

/// Runs one tool call (dotted name, e.g. `doc.apply`) and answers the bridge's
/// `{ok, result}` / `{ok: false, error}`.
pub trait ToolRunner: Send + Sync {
    fn call(&self, tool: String, params: Value) -> BoxFuture<'_, Value>;
}

pub trait Sink: Send + Sync {
    fn emit(&self, ev: Event);
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum Event {
    /// Assistant text as it streams.
    Text { delta: String },
    /// A request went out (the panel shows it is waiting).
    Request { n: u32 },
    #[serde(rename_all = "camelCase")]
    ToolStart { call_id: String, name: String, label: Option<String> },
    #[serde(rename_all = "camelCase")]
    ToolEnd { call_id: String, ok: bool, code: Option<String> },
    /// The tool call is waiting on the user's answer to this approval (the
    /// panel renders the same approval object the MCP chip would, inline).
    #[serde(rename_all = "camelCase")]
    Approval { call_id: String, approval_id: String },
    /// Stop arrived while an approval was open: the panel answers it Deny.
    #[serde(rename_all = "camelCase")]
    ApprovalCancel { approval_id: String },
    #[serde(rename_all = "camelCase")]
    Usage {
        input: u64,
        output: u64,
        cache_read: u64,
        cache_write: u64,
        /// None when the model has no listed price.
        cost_usd: Option<f64>,
        spent_usd: f64,
        cost_known: bool,
        model: Option<String>,
    },
    /// The provider was busy; trying again in `after_ms`.
    #[serde(rename_all = "camelCase")]
    Retrying { code: String, after_ms: u64 },
    Error { code: String, message: String },
    /// The turn is over. `stop`: end, cancelled, maxTokens, refusal, toolCap,
    /// spendCap, error, other.
    Done { stop: String, category: Option<String>, detail: Option<String> },
}

#[derive(Debug, Clone)]
pub struct Conversation {
    pub id: String,
    pub history: Vec<Value>,
    pub spent_usd: f64,
    /// false once a request could not be priced: the spend cap then cannot
    /// hold, and the panel says so.
    pub cost_known: bool,
    /// App notices for the model, sent with the next request.
    pub notes: Vec<String>,
    /// The document generation the model last saw.
    pub last_generation: Option<u64>,
    pub requests: u32,
}

impl Conversation {
    pub fn new(id: String) -> Self {
        Conversation { id, history: vec![], spent_usd: 0.0, cost_known: true, notes: vec![], last_generation: None, requests: 0 }
    }

    /// Does the history end with the model's turn (so a new request needs
    /// the user's words first)?
    pub fn ends_with_model(&self) -> bool {
        match self.history.last() {
            None => true,
            Some(v) => {
                v.get("role").and_then(Value::as_str) == Some("assistant")
                    || matches!(v.get("type").and_then(Value::as_str), Some("reasoning" | "function_call"))
            }
        }
    }
}

pub struct TurnConfig {
    pub ctx: RequestCtx,
    pub pricing: Pricing,
    pub max_tool_calls: u32,
    pub max_usd: f64,
}

pub struct TurnInput {
    /// None: carry on from where the history stands.
    pub text: Option<String>,
    /// The document generation as the user sent this.
    pub generation: Option<u64>,
}

/// What continuing asks for when the model had the last word.
pub const CONTINUE_TEXT: &str = "Continue.";

/// The MCP name of a tool (`doc_apply`) as the bridge spells it (`doc.apply`).
pub fn dotted(name: &str) -> String {
    name.replacen('_', ".", 1)
}

/// A tool result as the model will see it: the bridge's JSON, capped.
pub fn render_result(v: &Value) -> (String, bool) {
    let is_error = v.get("ok").and_then(Value::as_bool) != Some(true);
    let text = serde_json::to_string(v).unwrap_or_else(|_| "{\"ok\":false}".into());
    (cap(text), is_error)
}

fn cap(text: String) -> String {
    if text.len() <= MAX_RESULT_BYTES {
        return text;
    }
    let total = text.len();
    let mut end = MAX_RESULT_BYTES - 120;
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    format!("{}\n[truncated: this result was {total} bytes and only the first {end} are shown; narrow the query]", &text[..end])
}

fn not_run(why: &str) -> Value {
    json!({ "ok": false, "error": { "code": "notRun", "message": why } })
}

async fn wait_cancel(rx: &mut watch::Receiver<bool>) {
    loop {
        if *rx.borrow_and_update() {
            return;
        }
        if rx.changed().await.is_err() {
            // the sender is gone: nobody can cancel any more
            std::future::pending::<()>().await;
        }
    }
}

fn is_cancelled(rx: &watch::Receiver<bool>) -> bool {
    *rx.borrow()
}

enum End {
    Cancelled,
    Failed(WireError),
}

fn net_error(e: &reqwest::Error) -> WireError {
    if e.is_timeout() {
        WireError::new("timedOut", "the provider did not answer in time")
    } else if e.is_connect() {
        WireError::new("network", "could not connect to the provider (offline, or the address is wrong)")
    } else {
        WireError::new("network", format!("the connection failed ({e})"))
    }
}

async fn sleep_or_cancel(ms: u64, cancel: &mut watch::Receiver<bool>) -> bool {
    tokio::select! {
        _ = tokio::time::sleep(Duration::from_millis(ms)) => false,
        _ = wait_cancel(cancel) => true,
    }
}

/// One request: send (retrying a busy provider before any output), stream,
/// and parse to a complete reply.
async fn one_request(
    http: &reqwest::Client,
    wire: &dyn Wire,
    req: &HttpRequest,
    sink: &dyn Sink,
    cancel: &mut watch::Receiver<bool>,
) -> Result<Reply, End> {
    let body = serde_json::to_vec(&req.body).map_err(|e| End::Failed(WireError::new("badRequest", e.to_string())))?;
    let mut attempt = 0;
    let mut resp = loop {
        let mut rb = http.post(&req.url).body(body.clone());
        for (k, v) in &req.headers {
            rb = rb.header(k.as_str(), v.as_str());
        }
        let sent = tokio::select! {
            r = rb.send() => r,
            _ = wait_cancel(cancel) => return Err(End::Cancelled),
        };
        let resp = match sent {
            Ok(r) => r,
            Err(e) => {
                let we = net_error(&e);
                if attempt < MAX_RETRIES && e.is_timeout() {
                    attempt += 1;
                    sink.emit(Event::Retrying { code: we.code.clone(), after_ms: 2000 });
                    if sleep_or_cancel(2000, cancel).await {
                        return Err(End::Cancelled);
                    }
                    continue;
                }
                return Err(End::Failed(we));
            }
        };
        let status = resp.status().as_u16();
        if resp.status().is_success() {
            break resp;
        }
        let retry_after = resp
            .headers()
            .get("retry-after")
            .and_then(|h| h.to_str().ok())
            .and_then(|s| s.trim().parse::<u64>().ok())
            .map(|s| (s * 1000).min(20_000));
        let text = tokio::select! {
            t = resp.text() => t.unwrap_or_default(),
            _ = wait_cancel(cancel) => return Err(End::Cancelled),
        };
        let we = WireError::new(status_code(status), error_message(status, &text));
        if attempt < MAX_RETRIES && matches!(status, 429 | 500 | 502 | 503 | 504 | 529) {
            attempt += 1;
            let ms = retry_after.unwrap_or(2000 * 3u64.pow(attempt - 1));
            sink.emit(Event::Retrying { code: we.code.clone(), after_ms: ms });
            if sleep_or_cancel(ms, cancel).await {
                return Err(End::Cancelled);
            }
            continue;
        }
        return Err(End::Failed(we));
    };

    let mut dec = SseDecoder::new();
    let mut parser = wire.parser();
    loop {
        let chunk = tokio::select! {
            c = tokio::time::timeout(IDLE_TIMEOUT, resp.chunk()) => c,
            _ = wait_cancel(cancel) => return Err(End::Cancelled),
        };
        let bytes = match chunk {
            Err(_) => return Err(End::Failed(WireError::new("timedOut", "the provider stopped sending mid-reply"))),
            Ok(Err(e)) => return Err(End::Failed(net_error(&e))),
            Ok(Ok(None)) => break,
            Ok(Ok(Some(b))) => b,
        };
        let events = dec.push(&bytes).map_err(|m| End::Failed(WireError::new("badStream", m)))?;
        for ev in events {
            for p in parser.feed(&ev).map_err(End::Failed)? {
                let Piece::Text(delta) = p;
                sink.emit(Event::Text { delta });
            }
        }
    }
    for ev in dec.finish() {
        for p in parser.feed(&ev).map_err(End::Failed)? {
            let Piece::Text(delta) = p;
            sink.emit(Event::Text { delta });
        }
    }
    parser.finish().map_err(End::Failed)
}

fn done(sink: &dyn Sink, stop: &str, category: Option<String>, detail: Option<String>) {
    sink.emit(Event::Done { stop: stop.into(), category, detail });
}

/// Run a tool call through the runner; when it parks on an approval, wait for
/// the user's answer (it is the user's to give, so a Stop only asks the panel
/// to answer Deny and keeps waiting for the outcome).
async fn run_tool(runner: &dyn ToolRunner, sink: &dyn Sink, call_id: &str, tool: String, input: Value, cancel: &mut watch::Receiver<bool>) -> Value {
    let first = runner.call(tool, input).await;
    let Some(approval_id) = first
        .get("ok")
        .and_then(Value::as_bool)
        .filter(|ok| !ok)
        .and_then(|_| first.pointer("/error/details/approvalId"))
        .and_then(Value::as_str)
        .filter(|_| first.pointer("/error/code").and_then(Value::as_str) == Some("approvalRequired"))
        .map(str::to_string)
    else {
        return first;
    };
    sink.emit(Event::Approval { call_id: call_id.into(), approval_id: approval_id.clone() });
    let mut asked_to_deny = false;
    loop {
        if is_cancelled(cancel) && !asked_to_deny {
            asked_to_deny = true;
            sink.emit(Event::ApprovalCancel { approval_id: approval_id.clone() });
        }
        let wait = runner.call("approval.wait".into(), json!({ "id": approval_id }));
        // a Stop while waiting asks the panel to Deny, then waits for the outcome
        let r = if asked_to_deny {
            wait.await
        } else {
            tokio::pin!(wait);
            tokio::select! {
                r = &mut wait => r,
                _ = wait_cancel(cancel) => {
                    asked_to_deny = true;
                    sink.emit(Event::ApprovalCancel { approval_id: approval_id.clone() });
                    wait.await
                }
            }
        };
        if r.pointer("/error/code").and_then(Value::as_str) == Some("approvalPending") {
            continue;
        }
        let mut r = r;
        if r.get("ok").and_then(Value::as_bool) == Some(true) {
            if let Some(o) = r.as_object_mut() {
                o.insert("approvedByUser".into(), json!(true));
            }
        }
        return r;
    }
}

/// Run one turn to its end. Every way out emits exactly one `Done`.
pub async fn run_turn(
    conv: &mut Conversation,
    input: TurnInput,
    cfg: &TurnConfig,
    wire: &dyn Wire,
    http: &reqwest::Client,
    runner: &dyn ToolRunner,
    sink: &dyn Sink,
    mut cancel: watch::Receiver<bool>,
) {
    let model = cfg.ctx.model.clone();
    if let (Some(seen), Some(now)) = (conv.last_generation, input.generation) {
        if seen != now {
            conv.notes.push(format!(
                "The user changed the document since your last turn (generation {seen} -> {now}). Read it again before relying on what you saw."
            ));
        }
    }
    let text = match input.text {
        Some(t) => Some(t),
        None if conv.ends_with_model() => Some(CONTINUE_TEXT.to_string()),
        None => None,
    };
    if let Some(t) = &text {
        conv.history.extend(wire.user_text(t));
    }
    let mut tools_ran = false;
    let mut tool_calls = 0u32;
    let mut continuations = 0u32;

    let outcome: (String, Option<String>, Option<String>) = 'turn: loop {
        if conv.cost_known && conv.spent_usd >= cfg.max_usd {
            break 'turn ("spendCap".into(), None, Some(format!("{:.2}", conv.spent_usd)));
        }
        if is_cancelled(&cancel) {
            conv.notes.push("The user stopped your last turn.".into());
            break 'turn ("cancelled".into(), None, None);
        }
        // notices go right before the request: an Anthropic system message has
        // to follow a user turn and be followed by the reply
        if !conv.notes.is_empty() {
            let notes = std::mem::take(&mut conv.notes);
            conv.history.extend(wire.notices(&notes, &model));
        }
        conv.requests += 1;
        sink.emit(Event::Request { n: conv.requests });
        let req = wire.request(&conv.history, &cfg.ctx);
        println!("[assistant] request {} to {} model {}", conv.requests, host_of(&req.url), model);
        let reply = match one_request(http, wire, &req, sink, &mut cancel).await {
            Ok(r) => r,
            Err(End::Cancelled) => {
                conv.notes.push("The user stopped your last reply before it finished, and it was not kept.".into());
                break 'turn ("cancelled".into(), None, None);
            }
            Err(End::Failed(e)) => {
                println!("[assistant] request {} failed: {}", conv.requests, e.code);
                sink.emit(Event::Error { code: e.code.clone(), message: e.message.clone() });
                break 'turn ("error".into(), Some(e.code), None);
            }
        };

        let cost = cfg.pricing.cost(&reply.usage);
        match cost {
            Some(c) => conv.spent_usd += c,
            None => conv.cost_known = false,
        }
        let u = reply.usage;
        println!(
            "[assistant] usage in {} out {} cacheRead {} cacheWrite {}",
            u.input, u.output, u.cache_read, u.cache_write
        );
        sink.emit(Event::Usage {
            input: u.input,
            output: u.output,
            cache_read: u.cache_read,
            cache_write: u.cache_write,
            cost_usd: cost,
            spent_usd: conv.spent_usd,
            cost_known: conv.cost_known,
            model: reply.model.clone(),
        });

        if let Stop::Refusal { category, text } = &reply.stop {
            // never appended: a refused reply is discarded, partial or not
            conv.notes.push("Your last reply was declined by the provider's safety system and was not kept.".into());
            break 'turn ("refusal".into(), category.clone(), text.clone());
        }
        conv.history.extend(reply.items.clone());

        if reply.stop == Stop::PauseTurn && reply.calls.is_empty() {
            continuations += 1;
            if continuations > MAX_CONTINUATIONS {
                break 'turn ("other".into(), None, Some("pause_turn".into()));
            }
            continue;
        }
        if reply.calls.is_empty() {
            match &reply.stop {
                Stop::MaxTokens => break 'turn ("maxTokens".into(), None, None),
                Stop::EndTurn | Stop::ToolUse => break 'turn ("end".into(), None, None),
                Stop::Other(s) => break 'turn ("other".into(), None, Some(s.clone())),
                _ => break 'turn ("end".into(), None, None),
            }
        }

        // a reply cut off (or stopped for any reason but tool use) never runs
        // its calls: a truncated input can parse as a valid smaller one
        let runnable = matches!(reply.stop, Stop::ToolUse | Stop::EndTurn);
        let mut results = Vec::with_capacity(reply.calls.len());
        let mut capped = false;
        for call in &reply.calls {
            let outcome = if !runnable {
                not_run("not run: your reply was cut off before it finished; call it again")
            } else if is_cancelled(&cancel) {
                not_run("not run: the user pressed Stop")
            } else if !cfg.ctx.tools.iter().any(|t| t.name == call.name) {
                json!({ "ok": false, "error": { "code": "unknownTool", "message": format!("there is no tool {:?}; the tools are the ones you were given", call.name) } })
            } else if tool_calls >= cfg.max_tool_calls {
                capped = true;
                not_run(&format!("not run: the limit of {} tool calls in one turn was reached; the user can let you continue", cfg.max_tool_calls))
            } else {
                match &call.input {
                    Err(raw) => {
                        let mut s = raw.clone();
                        s.truncate(s.char_indices().nth(2000).map(|(i, _)| i).unwrap_or(s.len()));
                        json!({ "ok": false, "error": { "code": "INVALID_JSON", "message": "the arguments were not a JSON object", "received": s } })
                    }
                    Ok(args) => {
                        tool_calls += 1;
                        tools_ran = true;
                        let label = args.get("label").and_then(Value::as_str).map(|l| l.chars().take(120).collect::<String>());
                        sink.emit(Event::ToolStart { call_id: call.id.clone(), name: call.name.clone(), label });
                        let r = run_tool(runner, sink, &call.id, dotted(&call.name), args.clone(), &mut cancel).await;
                        let ok = r.get("ok").and_then(Value::as_bool) == Some(true);
                        let code = r.pointer("/error/code").and_then(Value::as_str).map(str::to_string);
                        sink.emit(Event::ToolEnd { call_id: call.id.clone(), ok, code });
                        r
                    }
                }
            };
            let (content, is_error) = render_result(&outcome);
            results.push(ToolOutcome { id: call.id.clone(), content, is_error });
        }
        conv.history.extend(wire.tool_results(&results));

        if !runnable {
            match &reply.stop {
                Stop::MaxTokens => break 'turn ("maxTokens".into(), None, None),
                Stop::Other(s) => break 'turn ("other".into(), None, Some(s.clone())),
                _ => break 'turn ("other".into(), None, None),
            }
        }
        if is_cancelled(&cancel) {
            conv.notes.push("The user pressed Stop during your last turn: tool calls already running finished, the rest did not run.".into());
            break 'turn ("cancelled".into(), None, None);
        }
        if capped {
            break 'turn ("toolCap".into(), None, Some(cfg.max_tool_calls.to_string()));
        }
    };

    // what the model has now seen of the document: after its own edits, the
    // generation they left; otherwise the one the user sent this with
    conv.last_generation = if tools_ran {
        runner
            .call("build.status".into(), json!({}))
            .await
            .pointer("/result/generation")
            .and_then(Value::as_u64)
            .or(input.generation)
    } else {
        input.generation.or(conv.last_generation)
    };
    done(sink, &outcome.0, outcome.1, outcome.2);
}

fn host_of(url: &str) -> String {
    reqwest::Url::parse(url).ok().and_then(|u| u.host_str().map(str::to_string)).unwrap_or_default()
}

#[cfg(test)]
pub mod tests;
