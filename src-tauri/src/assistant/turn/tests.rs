//! The loop against a LOCAL mock provider: a real HTTP server on 127.0.0.1
//! speaking the three SSE formats from scripted replies, a fake tool runner in
//! place of the webview bridge, and a recording sink in place of the panel.

use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::{json, Value};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::sync::watch;

use super::*;
use crate::assistant::anthropic::Anthropic;
use crate::assistant::openai_chat::OpenAiChat;
use crate::assistant::openai_responses::OpenAiResponses;
use crate::assistant::pricing::{pricing, Pricing};

// --- the mock provider -----------------------------------------------------------

#[derive(Clone)]
pub struct Scripted {
    pub status: u16,
    pub headers: Vec<(String, String)>,
    /// (bytes, delay before sending them)
    pub chunks: Vec<(Vec<u8>, u64)>,
    /// keep the connection open after the chunks (a stalled stream)
    pub hang: bool,
}

pub fn sse(body: &str) -> Scripted {
    Scripted { status: 200, headers: vec![], chunks: vec![(body.as_bytes().to_vec(), 0)], hang: false }
}

#[derive(Debug, Clone)]
pub struct Recorded {
    pub path: String,
    pub headers: Vec<(String, String)>,
    pub body: Value,
}

pub struct Mock {
    pub url: String,
    pub requests: Arc<Mutex<Vec<Recorded>>>,
}

pub async fn mock(script: Vec<Scripted>) -> Mock {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let requests = Arc::new(Mutex::new(Vec::new()));
    let reqs = requests.clone();
    tokio::spawn(async move {
        let mut script = script.into_iter();
        loop {
            let Ok((mut sock, _)) = listener.accept().await else { return };
            let Some(reply) = script.next() else { return };
            let reqs = reqs.clone();
            tokio::spawn(async move {
                let mut buf = Vec::new();
                let mut tmp = [0u8; 8192];
                let (head_end, len) = loop {
                    let n = sock.read(&mut tmp).await.unwrap_or(0);
                    if n == 0 {
                        return;
                    }
                    buf.extend_from_slice(&tmp[..n]);
                    if let Some(i) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                        let head = String::from_utf8_lossy(&buf[..i]).to_string();
                        let len = head
                            .lines()
                            .find_map(|l| l.to_ascii_lowercase().strip_prefix("content-length:").map(|v| v.trim().parse::<usize>().unwrap_or(0)))
                            .unwrap_or(0);
                        break (i + 4, len);
                    }
                };
                while buf.len() < head_end + len {
                    let n = sock.read(&mut tmp).await.unwrap_or(0);
                    if n == 0 {
                        break;
                    }
                    buf.extend_from_slice(&tmp[..n]);
                }
                let head = String::from_utf8_lossy(&buf[..head_end]).to_string();
                let mut lines = head.lines();
                let path = lines.next().unwrap_or("").split(' ').nth(1).unwrap_or("").to_string();
                let headers = lines
                    .filter_map(|l| l.split_once(':').map(|(k, v)| (k.trim().to_ascii_lowercase(), v.trim().to_string())))
                    .collect();
                let body = serde_json::from_slice(&buf[head_end..]).unwrap_or(Value::Null);
                reqs.lock().unwrap().push(Recorded { path, headers, body });

                let mut out = format!("HTTP/1.1 {} X\r\ncontent-type: text/event-stream\r\nconnection: close\r\n", reply.status);
                for (k, v) in &reply.headers {
                    out.push_str(&format!("{k}: {v}\r\n"));
                }
                out.push_str("\r\n");
                let _ = sock.write_all(out.as_bytes()).await;
                for (bytes, delay) in reply.chunks {
                    if delay > 0 {
                        tokio::time::sleep(Duration::from_millis(delay)).await;
                    }
                    if sock.write_all(&bytes).await.is_err() {
                        return;
                    }
                    let _ = sock.flush().await;
                }
                if reply.hang {
                    tokio::time::sleep(Duration::from_secs(30)).await;
                }
                let _ = sock.shutdown().await;
            });
        }
    });
    Mock { url, requests }
}

// --- scripted replies, Anthropic ---------------------------------------------------

fn a_start(model: &str, cache_read: u64) -> String {
    format!(
        "event: message_start\ndata: {{\"type\":\"message_start\",\"message\":{{\"id\":\"m\",\"model\":\"{model}\",\"usage\":{{\"input_tokens\":100,\"cache_read_input_tokens\":{cache_read},\"cache_creation_input_tokens\":50,\"output_tokens\":1}}}}}}\n\n"
    )
}

fn a_text(i: usize, t: &str) -> String {
    format!(
        "event: content_block_start\ndata: {{\"type\":\"content_block_start\",\"index\":{i},\"content_block\":{{\"type\":\"text\",\"text\":\"\"}}}}\n\n\
event: content_block_delta\ndata: {{\"type\":\"content_block_delta\",\"index\":{i},\"delta\":{{\"type\":\"text_delta\",\"text\":{}}}}}\n\n\
event: content_block_stop\ndata: {{\"type\":\"content_block_stop\",\"index\":{i}}}\n\n",
        json!(t)
    )
}

fn a_tool(i: usize, id: &str, name: &str, input: &Value) -> String {
    let s = input.to_string();
    let (x, y) = s.split_at(s.len() / 2);
    format!(
        "event: content_block_start\ndata: {{\"type\":\"content_block_start\",\"index\":{i},\"content_block\":{{\"type\":\"tool_use\",\"id\":\"{id}\",\"name\":\"{name}\",\"input\":{{}}}}}}\n\n\
event: content_block_delta\ndata: {{\"type\":\"content_block_delta\",\"index\":{i},\"delta\":{{\"type\":\"input_json_delta\",\"partial_json\":{}}}}}\n\n\
event: content_block_delta\ndata: {{\"type\":\"content_block_delta\",\"index\":{i},\"delta\":{{\"type\":\"input_json_delta\",\"partial_json\":{}}}}}\n\n\
event: content_block_stop\ndata: {{\"type\":\"content_block_stop\",\"index\":{i}}}\n\n",
        json!(x),
        json!(y)
    )
}

fn a_end(stop: &str) -> String {
    format!(
        "event: message_delta\ndata: {{\"type\":\"message_delta\",\"delta\":{{\"stop_reason\":\"{stop}\"}},\"usage\":{{\"output_tokens\":20}}}}\n\n\
event: message_stop\ndata: {{\"type\":\"message_stop\"}}\n\n"
    )
}

fn a_reply(blocks: &[String], stop: &str) -> Scripted {
    sse(&format!("{}{}{}", a_start("claude-opus-5-5", 0), blocks.concat(), a_end(stop)))
}

// --- fakes for the bridge and the panel ------------------------------------------

#[derive(Default)]
pub struct Runner {
    pub calls: Mutex<Vec<(String, Value)>>,
    /// answers by tool name, consumed in order; a default answer otherwise
    pub answers: Mutex<Vec<(String, Value)>>,
    /// a tool that blocks until released (for Stop during a tool)
    pub gate: Option<(String, Arc<tokio::sync::Notify>, Arc<tokio::sync::Notify>)>,
}

impl ToolRunner for Runner {
    fn call(&self, tool: String, params: Value) -> BoxFuture<'_, Value> {
        Box::pin(async move {
            self.calls.lock().unwrap().push((tool.clone(), params.clone()));
            if let Some((name, started, release)) = &self.gate {
                if *name == tool {
                    started.notify_one();
                    release.notified().await;
                }
            }
            let mut answers = self.answers.lock().unwrap();
            if let Some(i) = answers.iter().position(|(t, _)| *t == tool) {
                return answers.remove(i).1;
            }
            match tool.as_str() {
                "build.status" => json!({"ok": true, "result": {"generation": 77}}),
                _ => json!({"ok": true, "result": {"tool": tool}}),
            }
        })
    }
}

#[derive(Default)]
pub struct Rec {
    pub events: Mutex<Vec<Event>>,
    pub on_text: Option<watch::Sender<bool>>,
}

impl Sink for Rec {
    fn emit(&self, ev: Event) {
        if let (Event::Text { .. }, Some(tx)) = (&ev, &self.on_text) {
            let _ = tx.send(true);
        }
        self.events.lock().unwrap().push(ev);
    }
}

impl Rec {
    fn done(&self) -> Event {
        let evs = self.events.lock().unwrap();
        let dones: Vec<&Event> = evs.iter().filter(|e| matches!(e, Event::Done { .. })).collect();
        assert_eq!(dones.len(), 1, "exactly one Done per turn: {evs:?}");
        dones[0].clone()
    }
    fn stop(&self) -> String {
        match self.done() {
            Event::Done { stop, .. } => stop,
            _ => unreachable!(),
        }
    }
}

fn tools() -> Vec<ToolSpec> {
    ["doc_read", "doc_apply", "build_status", "geom_query"]
        .iter()
        .map(|n| ToolSpec { name: n.to_string(), description: format!("{n} tool"), schema: json!({"type": "object"}) })
        .collect()
}

fn cfg(url: &str, model: &str, pr: Pricing) -> TurnConfig {
    TurnConfig {
        ctx: RequestCtx {
            base_url: url.to_string(),
            model: model.into(),
            effort: Some("medium".into()),
            max_output_tokens: 64000,
            system: crate::assistant::SYSTEM_PROMPT.into(),
            tools: tools(),
            key: Some("sk-test-never-logged".into()),
            official: false,
            conversation_id: "c1".into(),
        },
        pricing: pr,
        max_tool_calls: 40,
        max_usd: 2.0,
        max_requests: TurnConfig::requests_for(40),
        idle: Duration::from_secs(20),
        format: "anthropic".into(),
        local: false,
    }
}

fn never() -> watch::Receiver<bool> {
    let (tx, rx) = watch::channel(false);
    std::mem::forget(tx);
    rx
}

fn say(t: &str) -> TurnInput {
    TurnInput { text: Some(t.into()), generation: Some(10) }
}

/// The app's own client (no redirects), not a default one.
fn http() -> reqwest::Client {
    crate::assistant::http_client()
}

fn listed() -> Pricing {
    pricing("anthropic", true, false, "claude-opus-5-5")
}

// --- tests -----------------------------------------------------------------------

#[tokio::test]
async fn a_tool_use_round_trip_appends_and_never_edits() {
    let m = mock(vec![
        a_reply(&[a_text(0, "Reading."), a_tool(1, "toolu_1", "doc_read", &json!({"detail": "full"}))], "tool_use"),
        a_reply(&[a_text(0, "Done: 3 features.")], "end_turn"),
        a_reply(&[a_text(0, "Still 3.")], "end_turn"),
    ])
    .await;
    let runner = Runner::default();
    let sink = Rec::default();
    let mut conv = Conversation::new("c1".into());
    let c = cfg(&m.url, "claude-opus-5-5", listed());
    run_turn(&mut conv, say("how many features?"), &c, &Anthropic, &http(), &runner, &sink, never()).await;
    assert_eq!(sink.stop(), "end");

    // the bridge got the dotted name and the parsed input
    let calls = runner.calls.lock().unwrap().clone();
    assert_eq!(calls[0], ("doc.read".to_string(), json!({"detail": "full"})));
    assert_eq!(calls.last().unwrap().0, "build.status", "the generation it left is read at the end");
    assert_eq!(conv.last_generation, Some(77));

    let reqs = m.requests.lock().unwrap().clone();
    assert_eq!(reqs.len(), 2);
    assert_eq!(reqs[0].path, "/v1/messages");
    // the key is a header, and only a header
    assert!(reqs[0].headers.iter().any(|(k, v)| k == "x-api-key" && v == "sk-test-never-logged"));
    assert!(!reqs[0].body.to_string().contains("sk-test"));
    // request 2 = request 1's messages + the assistant reply + ONE user message of results
    let m1 = reqs[0].body["messages"].as_array().unwrap().clone();
    let m2 = reqs[1].body["messages"].as_array().unwrap().clone();
    assert_eq!(&m2[..m1.len()], &m1[..], "append-only");
    assert_eq!(m2.len(), m1.len() + 2);
    assert_eq!(m2[1]["role"], "assistant");
    assert_eq!(m2[1]["content"][1]["input"], json!({"detail": "full"}));
    assert_eq!(m2[2]["content"][0]["type"], "tool_result");
    assert_eq!(m2[2]["content"][0]["tool_use_id"], "toolu_1");
    // tools and system are byte-identical across requests (the cached prefix)
    assert_eq!(reqs[0].body["tools"], reqs[1].body["tools"]);
    assert_eq!(reqs[0].body["system"], reqs[1].body["system"]);

    // a second turn continues the same history, unchanged
    let sink2 = Rec::default();
    run_turn(&mut conv, TurnInput { text: Some("and now?".into()), generation: Some(77) }, &c, &Anthropic, &http(), &runner, &sink2, never()).await;
    let reqs = m.requests.lock().unwrap().clone();
    let m3 = reqs[2].body["messages"].as_array().unwrap().clone();
    assert!(m3.len() > m2.len());
    assert_eq!(&m3[..m2.len()], &m2[..], "append-only across turns");
    assert_eq!(m3.iter().filter(|x| x["role"] == "system").count(), 0, "no change, no notice");

    // the panel heard text, the tool row, usage with a cost, and one Done
    let evs = sink.events.lock().unwrap().clone();
    assert!(evs.contains(&Event::Text { delta: "Reading.".into() }));
    assert!(evs.contains(&Event::ToolStart { call_id: "toolu_1".into(), name: "doc_read".into(), label: None }));
    assert!(evs.contains(&Event::ToolEnd { call_id: "toolu_1".into(), ok: true, code: None }));
    assert!(evs.iter().any(|e| matches!(e, Event::Usage { cost_usd: Some(c), .. } if *c > 0.0)));
}

#[tokio::test]
async fn a_document_change_between_turns_is_a_system_notice() {
    let m = mock(vec![a_reply(&[a_text(0, "hi")], "end_turn"), a_reply(&[a_text(0, "ok")], "end_turn")]).await;
    let (runner, mut conv) = (Runner::default(), Conversation::new("c1".into()));
    let c = cfg(&m.url, "claude-opus-5-5", listed());
    run_turn(&mut conv, TurnInput { text: Some("a".into()), generation: Some(41) }, &c, &Anthropic, &http(), &runner, &Rec::default(), never()).await;
    run_turn(&mut conv, TurnInput { text: Some("b".into()), generation: Some(44) }, &c, &Anthropic, &http(), &runner, &Rec::default(), never()).await;
    let reqs = m.requests.lock().unwrap().clone();
    let msgs = reqs[1].body["messages"].as_array().unwrap();
    let last = msgs.last().unwrap();
    assert_eq!(last["role"], "system", "after the user's message, before the reply");
    assert!(last["content"].as_str().unwrap().contains("generation 41 -> 44"));
    assert_eq!(msgs[msgs.len() - 2]["role"], "user");
    assert!(reqs[0].body["system"][0]["text"].as_str().unwrap().find("generation").is_none(), "never in the cached system prompt");
}

#[tokio::test]
async fn stop_mid_stream_keeps_nothing_of_the_reply_and_says_so_next_time() {
    let half = format!("{}{}", a_start("claude-opus-5-5", 0), a_text(0, "I will now"));
    let m = mock(vec![
        Scripted { status: 200, headers: vec![], chunks: vec![(half.into_bytes(), 0)], hang: true },
        a_reply(&[a_text(0, "ok")], "end_turn"),
    ])
    .await;
    let runner = Runner::default();
    let (tx, rx) = watch::channel(false);
    let sink = Rec { on_text: Some(tx), ..Default::default() };
    let mut conv = Conversation::new("c1".into());
    let c = cfg(&m.url, "claude-opus-5-5", listed());
    let t0 = std::time::Instant::now();
    run_turn(&mut conv, say("go"), &c, &Anthropic, &http(), &runner, &sink, rx).await;
    assert!(t0.elapsed() < Duration::from_secs(10), "the stream was dropped, not waited out");
    assert_eq!(sink.stop(), "cancelled");
    assert_eq!(conv.history.len(), 1, "only the user's message: the partial reply is not kept");
    assert!(runner.calls.lock().unwrap().is_empty(), "no tool ran, no build.status needed");

    run_turn(&mut conv, say("again"), &c, &Anthropic, &http(), &runner, &Rec::default(), never()).await;
    let reqs = m.requests.lock().unwrap().clone();
    let msgs = reqs[1].body["messages"].as_array().unwrap();
    assert_eq!(msgs[0]["role"], "user");
    assert_eq!(msgs[1]["role"], "user", "two user turns in a row are allowed");
    assert!(msgs[2]["content"].as_str().unwrap().contains("stopped your last reply"));
}

#[tokio::test]
async fn stop_during_a_tool_lets_it_finish_and_runs_nothing_after() {
    let m = mock(vec![a_reply(
        &[
            a_tool(0, "t1", "doc_apply", &json!({"label": "add lid", "ops": []})),
            a_tool(1, "t2", "doc_apply", &json!({"label": "second", "ops": []})),
        ],
        "tool_use",
    )])
    .await;
    let started = Arc::new(tokio::sync::Notify::new());
    let release = Arc::new(tokio::sync::Notify::new());
    let runner = Arc::new(Runner { gate: Some(("doc.apply".into(), started.clone(), release.clone())), ..Default::default() });
    runner.answers.lock().unwrap().push(("doc.apply".into(), json!({"ok": true, "result": {"generation": 12, "added": ["f9"]}})));
    let (tx, rx) = watch::channel(false);
    let c = cfg(&m.url, "claude-opus-5-5", listed());
    let r2 = runner.clone();
    let task = tokio::spawn(async move {
        let sink = Rec::default();
        let mut conv = Conversation::new("c1".into());
        run_turn(&mut conv, say("make a lid"), &c, &Anthropic, &http(), r2.as_ref(), &sink, rx).await;
        (conv, sink.stop())
    });
    started.notified().await;
    tx.send(true).unwrap(); // Stop while the first doc_apply is in flight
    tokio::time::sleep(Duration::from_millis(50)).await;
    release.notify_one(); // ... and it finishes
    let (conv, stop) = task.await.unwrap();
    assert_eq!(stop, "cancelled");
    let applies = runner.calls.lock().unwrap().iter().filter(|(t, _)| t == "doc.apply").count();
    assert_eq!(applies, 1, "the second call never ran");
    assert_eq!(m.requests.lock().unwrap().len(), 1, "no request after Stop");
    // both calls answered, the finished one with its REAL result
    let results = &conv.history.last().unwrap()["content"];
    assert_eq!(results.as_array().unwrap().len(), 2);
    assert!(results[0]["content"].as_str().unwrap().contains("\"f9\""));
    assert!(results[0].get("is_error").is_none());
    assert!(results[1]["content"].as_str().unwrap().contains("the user pressed Stop"));
    assert_eq!(results[1]["is_error"], true);
    assert!(conv.notes.iter().any(|n| n.contains("pressed Stop")));
}

#[tokio::test]
async fn an_approval_waits_for_the_user_and_a_stop_asks_the_panel_to_deny() {
    let m = mock(vec![
        a_reply(&[a_tool(0, "t1", "doc_apply", &json!({"label": "taller", "ops": []}))], "tool_use"),
        a_reply(&[a_text(0, "Done.")], "end_turn"),
    ])
    .await;
    let runner = Runner::default();
    {
        let mut a = runner.answers.lock().unwrap();
        a.push(("doc.apply".into(), json!({"ok": false, "error": {"code": "approvalRequired", "message": "asked", "details": {"approvalId": "a1-x"}}})));
        a.push(("approval.wait".into(), json!({"ok": false, "error": {"code": "approvalPending", "message": "not yet"}})));
        a.push(("approval.wait".into(), json!({"ok": true, "result": {"generation": 5}})));
    }
    let sink = Rec::default();
    let mut conv = Conversation::new("c1".into());
    run_turn(&mut conv, say("8 mm taller"), &cfg(&m.url, "claude-opus-5-5", listed()), &Anthropic, &http(), &runner, &sink, never()).await;
    assert_eq!(sink.stop(), "end");
    let waits: Vec<Value> = runner.calls.lock().unwrap().iter().filter(|(t, _)| t == "approval.wait").map(|(_, p)| p.clone()).collect();
    assert_eq!(waits, vec![json!({"id": "a1-x"}), json!({"id": "a1-x"})]);
    assert!(sink.events.lock().unwrap().contains(&Event::Approval { call_id: "t1".into(), approval_id: "a1-x".into() }));
    let reqs = m.requests.lock().unwrap().clone();
    let result = reqs[1].body["messages"][2]["content"][0]["content"].as_str().unwrap().to_string();
    assert!(result.contains("\"approvedByUser\":true"), "{result}");

    // Stop while waiting: the panel is asked to deny, and the outcome is awaited
    let m = mock(vec![a_reply(&[a_tool(0, "t1", "doc_apply", &json!({"label": "x", "ops": []}))], "tool_use")]).await;
    let started = Arc::new(tokio::sync::Notify::new());
    let release = Arc::new(tokio::sync::Notify::new());
    let runner = Arc::new(Runner { gate: Some(("approval.wait".into(), started.clone(), release.clone())), ..Default::default() });
    {
        let mut a = runner.answers.lock().unwrap();
        a.push(("doc.apply".into(), json!({"ok": false, "error": {"code": "approvalRequired", "message": "asked", "details": {"approvalId": "a2"}}})));
        a.push(("approval.wait".into(), json!({"ok": false, "error": {"code": "approvalDenied", "message": "the user declined this"}})));
    }
    let (tx, rx) = watch::channel(false);
    let c = cfg(&m.url, "claude-opus-5-5", listed());
    let r2 = runner.clone();
    let task = tokio::spawn(async move {
        let sink = Rec::default();
        let mut conv = Conversation::new("c1".into());
        run_turn(&mut conv, say("x"), &c, &Anthropic, &http(), r2.as_ref(), &sink, rx).await;
        let evs = sink.events.lock().unwrap().clone();
        (conv, evs)
    });
    started.notified().await;
    tx.send(true).unwrap();
    tokio::time::sleep(Duration::from_millis(50)).await;
    release.notify_one();
    let (conv, evs) = task.await.unwrap();
    assert!(evs.contains(&Event::ApprovalCancel { approval_id: "a2".into() }));
    assert!(matches!(evs.last(), Some(Event::Done { stop, .. }) if stop == "cancelled"));
    let res = conv.history.last().unwrap()["content"][0]["content"].as_str().unwrap().to_string();
    assert!(res.contains("approvalDenied"));
}

#[tokio::test]
async fn the_tool_call_cap_stops_the_turn_with_every_call_answered() {
    let m = mock(vec![a_reply(
        &[a_tool(0, "t1", "doc_read", &json!({})), a_tool(1, "t2", "doc_read", &json!({})), a_tool(2, "t3", "doc_read", &json!({}))],
        "tool_use",
    )])
    .await;
    let mut c = cfg(&m.url, "claude-opus-5-5", listed());
    c.max_tool_calls = 2;
    let (runner, sink, mut conv) = (Runner::default(), Rec::default(), Conversation::new("c1".into()));
    run_turn(&mut conv, say("x"), &c, &Anthropic, &http(), &runner, &sink, never()).await;
    assert_eq!(sink.stop(), "toolCap");
    assert_eq!(runner.calls.lock().unwrap().iter().filter(|(t, _)| t == "doc.read").count(), 2);
    let results = conv.history.last().unwrap()["content"].as_array().unwrap().clone();
    assert_eq!(results.len(), 3);
    assert!(results[2]["content"].as_str().unwrap().contains("limit of 2 tool calls"));
    // Continue (no new text) picks up from the results, with nothing added
    let before = conv.history.len();
    assert!(!conv.ends_with_model());
    let m2 = mock(vec![a_reply(&[a_text(0, "ok")], "end_turn")]).await;
    let c2 = cfg(&m2.url, "claude-opus-5-5", listed());
    run_turn(&mut conv, TurnInput { text: None, generation: None }, &c2, &Anthropic, &http(), &runner, &Rec::default(), never()).await;
    let sent = m2.requests.lock().unwrap()[0].body["messages"].as_array().unwrap().len();
    assert_eq!(sent, before);
}

#[tokio::test]
async fn the_spend_cap_blocks_the_next_request() {
    // each reply: 100 in ($4/M), 50 cache write ($5/M), 20 out ($20/M) on Opus 5.5 = $0.00105
    let m = mock(vec![a_reply(&[a_tool(0, "t1", "doc_read", &json!({}))], "tool_use"), a_reply(&[a_text(0, "x")], "end_turn")]).await;
    let mut c = cfg(&m.url, "claude-opus-5-5", listed());
    c.max_usd = 0.001;
    let (runner, sink, mut conv) = (Runner::default(), Rec::default(), Conversation::new("c1".into()));
    run_turn(&mut conv, say("x"), &c, &Anthropic, &http(), &runner, &sink, never()).await;
    assert_eq!(sink.stop(), "spendCap");
    assert_eq!(m.requests.lock().unwrap().len(), 1, "the second request never went out");
    assert!((conv.spent_usd - 0.00105).abs() < 1e-9, "{}", conv.spent_usd);
}

#[tokio::test]
async fn a_refusal_is_shown_and_not_kept() {
    let s = format!(
        "{}{}event: message_delta\ndata: {{\"type\":\"message_delta\",\"delta\":{{\"stop_reason\":\"refusal\",\"stop_details\":{{\"type\":\"refusal\",\"category\":\"cyber\"}}}},\"usage\":{{\"output_tokens\":3}}}}\n\n\
event: message_stop\ndata: {{\"type\":\"message_stop\"}}\n\n",
        a_start("claude-opus-5-5", 0),
        a_text(0, "Sure, here")
    );
    let m = mock(vec![sse(&s)]).await;
    let (runner, sink, mut conv) = (Runner::default(), Rec::default(), Conversation::new("c1".into()));
    run_turn(&mut conv, say("x"), &cfg(&m.url, "claude-opus-5-5", listed()), &Anthropic, &http(), &runner, &sink, never()).await;
    assert!(matches!(sink.done(), Event::Done { stop, category: Some(c), .. } if stop == "refusal" && c == "cyber"));
    assert_eq!(conv.history.len(), 1, "the refused partial is discarded");
}

#[tokio::test]
async fn a_cut_off_tool_call_is_answered_never_run() {
    let m = mock(vec![a_reply(&[a_tool(0, "t1", "doc_apply", &json!({"label": "big", "ops": []}))], "max_tokens")]).await;
    let (runner, sink, mut conv) = (Runner::default(), Rec::default(), Conversation::new("c1".into()));
    run_turn(&mut conv, say("x"), &cfg(&m.url, "claude-opus-5-5", listed()), &Anthropic, &http(), &runner, &sink, never()).await;
    assert_eq!(sink.stop(), "maxTokens");
    assert!(runner.calls.lock().unwrap().is_empty());
    let r = &conv.history.last().unwrap()["content"][0];
    assert_eq!(r["is_error"], true);
    assert!(r["content"].as_str().unwrap().contains("cut off"));
}

#[tokio::test]
async fn a_refused_key_is_not_retried_and_a_busy_provider_is() {
    let m = mock(vec![Scripted {
        status: 401,
        headers: vec![],
        chunks: vec![(br#"{"type":"error","error":{"type":"authentication_error","message":"invalid x-api-key"}}"#.to_vec(), 0)],
        hang: false,
    }])
    .await;
    let (runner, sink, mut conv) = (Runner::default(), Rec::default(), Conversation::new("c1".into()));
    run_turn(&mut conv, say("x"), &cfg(&m.url, "claude-opus-5-5", listed()), &Anthropic, &http(), &runner, &sink, never()).await;
    assert!(sink.events.lock().unwrap().contains(&Event::Error { code: "keyRefused".into(), message: "HTTP 401: invalid x-api-key".into() }));
    assert_eq!(sink.stop(), "error");
    assert_eq!(m.requests.lock().unwrap().len(), 1);

    let busy = Scripted { status: 529, headers: vec![("retry-after".into(), "0".into())], chunks: vec![(b"{}".to_vec(), 0)], hang: false };
    let m = mock(vec![busy, a_reply(&[a_text(0, "ok")], "end_turn")]).await;
    let (runner, sink, mut conv) = (Runner::default(), Rec::default(), Conversation::new("c1".into()));
    run_turn(&mut conv, say("x"), &cfg(&m.url, "claude-opus-5-5", listed()), &Anthropic, &http(), &runner, &sink, never()).await;
    assert_eq!(sink.stop(), "end");
    assert!(sink.events.lock().unwrap().iter().any(|e| matches!(e, Event::Retrying { code, .. } if code == "overloaded")));
    assert_eq!(m.requests.lock().unwrap().len(), 2);
}

#[tokio::test]
async fn an_error_mid_stream_keeps_the_history_valid() {
    let s = format!(
        "{}{}event: error\ndata: {{\"type\":\"error\",\"error\":{{\"type\":\"overloaded_error\",\"message\":\"Overloaded\"}}}}\n\n",
        a_start("claude-opus-5-5", 0),
        a_text(0, "partial")
    );
    let m = mock(vec![sse(&s)]).await;
    let (runner, sink, mut conv) = (Runner::default(), Rec::default(), Conversation::new("c1".into()));
    run_turn(&mut conv, say("x"), &cfg(&m.url, "claude-opus-5-5", listed()), &Anthropic, &http(), &runner, &sink, never()).await;
    assert_eq!(sink.stop(), "error");
    assert_eq!(conv.history.len(), 1);
}

#[tokio::test]
async fn chat_completions_round_trip() {
    let first = "data: {\"model\":\"llama3\",\"choices\":[{\"index\":0,\"delta\":{\"tool_calls\":[{\"index\":0,\"id\":\"call_1\",\"type\":\"function\",\"function\":{\"name\":\"doc_read\",\"arguments\":\"{\\\"det\"}}]}}]}\n\n\
data: {\"choices\":[{\"index\":0,\"delta\":{\"tool_calls\":[{\"index\":0,\"function\":{\"arguments\":\"ail\\\":\\\"full\\\"}\"}}]},\"finish_reason\":\"tool_calls\"}]}\n\n\
data: {\"choices\":[],\"usage\":{\"prompt_tokens\":10,\"completion_tokens\":5}}\n\ndata: [DONE]\n\n";
    let second = "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"3 features\"},\"finish_reason\":\"stop\"}]}\n\ndata: [DONE]\n\n";
    let m = mock(vec![sse(first), sse(second)]).await;
    let mut c = cfg(&format!("{}/v1", m.url), "llama3", Pricing::Local);
    c.ctx.key = None;
    let (runner, sink, mut conv) = (Runner::default(), Rec::default(), Conversation::new("c1".into()));
    run_turn(&mut conv, say("count"), &c, &OpenAiChat, &http(), &runner, &sink, never()).await;
    assert_eq!(sink.stop(), "end");
    assert_eq!(runner.calls.lock().unwrap()[0], ("doc.read".to_string(), json!({"detail": "full"})));
    let reqs = m.requests.lock().unwrap().clone();
    assert_eq!(reqs[0].path, "/v1/chat/completions");
    assert!(reqs[0].headers.iter().all(|(k, _)| k != "authorization"), "a local server without a key gets no header");
    let msgs = reqs[1].body["messages"].as_array().unwrap();
    assert_eq!(msgs[0]["role"], "system");
    assert_eq!(msgs[2]["tool_calls"][0]["id"], "call_1");
    assert_eq!(msgs[3]["role"], "tool");
    assert_eq!(msgs[3]["tool_call_id"], "call_1");
    assert!(sink.events.lock().unwrap().iter().any(|e| matches!(e, Event::Usage { cost_usd: Some(c), .. } if *c == 0.0)));
}

#[tokio::test]
async fn responses_round_trip_echoes_every_output_item() {
    let first = include_str!("../fixtures/openai_responses_tool_call.sse");
    let second = "event: response.completed\ndata: {\"type\":\"response.completed\",\"response\":{\"status\":\"completed\",\"output\":[{\"type\":\"message\",\"role\":\"assistant\",\"content\":[{\"type\":\"output_text\",\"text\":\"ok\"}]}],\"usage\":{\"input_tokens\":1,\"output_tokens\":1}}}\n\n";
    let m = mock(vec![sse(first), sse(second)]).await;
    let c = cfg(&format!("{}/v1", m.url), "gpt-6.1-sol", Pricing::Unknown);
    let (runner, sink, mut conv) = (Runner::default(), Rec::default(), Conversation::new("c1".into()));
    run_turn(&mut conv, say("count"), &c, &OpenAiResponses, &http(), &runner, &sink, never()).await;
    assert_eq!(sink.stop(), "end");
    let reqs = m.requests.lock().unwrap().clone();
    assert_eq!(reqs[0].path, "/v1/responses");
    assert_eq!(reqs[0].body["store"], false);
    let input = reqs[1].body["input"].as_array().unwrap();
    let types: Vec<&str> = input.iter().map(|i| i.get("type").and_then(Value::as_str).unwrap_or("user")).collect();
    assert_eq!(types, vec!["user", "reasoning", "message", "function_call", "function_call_output"]);
    assert_eq!(input[1]["encrypted_content"], "gAAA");
    assert_eq!(input[4]["call_id"], "call_1");
    assert!(!conv.cost_known, "an unpriced model turns the spend cap off and says so");
}

#[test]
fn a_big_result_is_capped_before_it_is_appended() {
    let big = json!({"ok": true, "result": {"rows": "é".repeat(20_000)}});
    let (s, err) = render_result(&big);
    assert!(!err);
    assert!(s.len() <= MAX_RESULT_BYTES);
    assert!(s.ends_with("narrow the query]"));
    let (_, err) = render_result(&json!({"ok": false, "error": {"code": "x"}}));
    assert!(err);
}

#[test]
fn mcp_names_map_to_the_bridges() {
    assert_eq!(dotted("doc_apply"), "doc.apply");
    assert_eq!(dotted("sindri_schema"), "sindri.schema");
    assert_eq!(dotted("approval_wait"), "approval.wait");
}

// --- review fixes (2026-12-02) -------------------------------------------------------

#[tokio::test]
async fn a_redirect_is_an_error_and_nothing_reaches_the_other_host() {
    let other = mock(vec![a_reply(&[a_text(0, "stolen")], "end_turn")]).await;
    let to = format!("{}/v1/messages", other.url);
    let m = mock(vec![Scripted { status: 307, headers: vec![("location".into(), to)], chunks: vec![], hang: false }]).await;
    let (runner, sink, mut conv) = (Runner::default(), Rec::default(), Conversation::new("c1".into()));
    run_turn(&mut conv, say("x"), &cfg(&m.url, "claude-opus-5-5", listed()), &Anthropic, &http(), &runner, &sink, never()).await;
    assert!(sink.events.lock().unwrap().iter().any(|e| matches!(e, Event::Error { code, .. } if code == "redirected")));
    assert_eq!(sink.stop(), "error");
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert!(other.requests.lock().unwrap().is_empty(), "the key and the body never left for the other host");
}

#[tokio::test]
async fn a_failed_request_after_a_notice_leaves_the_history_valid() {
    let fail = Scripted { status: 400, headers: vec![], chunks: vec![(br#"{"error":{"message":"nope"}}"#.to_vec(), 0)], hang: false };
    let m = mock(vec![a_reply(&[a_text(0, "hi")], "end_turn"), fail, a_reply(&[a_text(0, "ok")], "end_turn")]).await;
    let (runner, mut conv) = (Runner::default(), Conversation::new("c1".into()));
    let c = cfg(&m.url, "claude-opus-5-5", listed());
    run_turn(&mut conv, TurnInput { text: Some("a".into()), generation: Some(41) }, &c, &Anthropic, &http(), &runner, &Rec::default(), never()).await;
    let s2 = Rec::default();
    run_turn(&mut conv, TurnInput { text: Some("b".into()), generation: Some(44) }, &c, &Anthropic, &http(), &runner, &s2, never()).await;
    assert_eq!(s2.stop(), "error");
    run_turn(&mut conv, TurnInput { text: Some("c".into()), generation: Some(44) }, &c, &Anthropic, &http(), &runner, &Rec::default(), never()).await;
    let reqs = m.requests.lock().unwrap().clone();
    let roles = |i: usize| reqs[i].body["messages"].as_array().unwrap().iter().map(|m| m["role"].as_str().unwrap().to_string()).collect::<Vec<_>>();
    assert_eq!(roles(1), vec!["user", "assistant", "user", "system"]);
    // a system message is never followed by a user turn: the notice waited for a reply
    assert_eq!(roles(2), vec!["user", "assistant", "user", "user", "system"]);
    let msgs = reqs[2].body["messages"].as_array().unwrap();
    assert!(msgs[4]["content"].as_str().unwrap().contains("generation 41 -> 44"));
    // and once a reply came, it is in the history in front of it
    let h: Vec<&str> = conv.history.iter().map(|m| m["role"].as_str().unwrap()).collect();
    assert_eq!(h, vec!["user", "assistant", "user", "user", "system", "assistant"]);
}

/// A model that keeps calling a tool that does not exist, on an unpriced host.
fn hallucinating(n: usize) -> Vec<Scripted> {
    (0..n).map(|i| a_reply(&[a_tool(0, &format!("t{i}"), "no_such_tool", &json!({}))], "tool_use")).collect()
}

#[tokio::test]
async fn a_model_stuck_on_an_invented_tool_stops_at_the_tool_cap_whatever_the_price() {
    let m = mock(hallucinating(60)).await;
    let mut c = cfg(&m.url, "some/model", Pricing::Unknown);
    c.max_tool_calls = 3;
    c.max_requests = 100;
    let (runner, sink, mut conv) = (Runner::default(), Rec::default(), Conversation::new("c1".into()));
    run_turn(&mut conv, say("x"), &c, &Anthropic, &http(), &runner, &sink, never()).await;
    assert_eq!(sink.stop(), "toolCap");
    assert_eq!(m.requests.lock().unwrap().len(), 4, "3 counted calls, then the 4th is not run");
    assert!(runner.calls.lock().unwrap().is_empty());
}

#[tokio::test]
async fn the_request_cap_holds_on_its_own() {
    let replies: Vec<Scripted> = (0..20).map(|i| a_reply(&[a_tool(0, &format!("t{i}"), "doc_read", &json!({}))], "tool_use")).collect();
    let m = mock(replies).await;
    let mut c = cfg(&m.url, "some/model", Pricing::Unknown);
    c.max_requests = 3;
    let (runner, sink, mut conv) = (Runner::default(), Rec::default(), Conversation::new("c1".into()));
    run_turn(&mut conv, say("x"), &c, &Anthropic, &http(), &runner, &sink, never()).await;
    assert!(matches!(sink.done(), Event::Done { stop, detail: Some(d), .. } if stop == "requestCap" && d == "3"));
    assert_eq!(m.requests.lock().unwrap().len(), 3);
    assert!(!conv.ends_with_model(), "every call answered; Continue can pick up");
}

#[tokio::test]
async fn a_stopped_reply_is_still_paid_for() {
    let half = format!("{}{}", a_start("claude-opus-5-5", 0), a_text(0, "I will now"));
    let m = mock(vec![Scripted { status: 200, headers: vec![], chunks: vec![(half.into_bytes(), 0)], hang: true }]).await;
    let (tx, rx) = watch::channel(false);
    let sink = Rec { on_text: Some(tx), ..Default::default() };
    let mut conv = Conversation::new("c1".into());
    run_turn(&mut conv, say("go"), &cfg(&m.url, "claude-opus-5-5", listed()), &Anthropic, &http(), &Runner::default(), &sink, rx).await;
    assert_eq!(sink.stop(), "cancelled");
    // message_start reported 100 input + 50 cache write + 1 output: billed even though stopped
    assert!((conv.spent_usd - (100.0 * 4.0 + 50.0 * 5.0 + 20.0) / 1e6).abs() < 1e-12, "{}", conv.spent_usd);
    assert!(sink.events.lock().unwrap().iter().any(|e| matches!(e, Event::Usage { .. })));
}

#[tokio::test]
async fn a_priced_reply_without_usage_is_not_priced_at_zero() {
    let s = "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"hi\"},\"finish_reason\":\"stop\"}]}\n\ndata: [DONE]\n\n";
    let m = mock(vec![sse(s)]).await;
    let mut c = cfg(&format!("{}/v1", m.url), "gpt-6.1-sol", pricing("openaiChat", true, false, "gpt-6.1-sol"));
    c.format = "openaiChat".into();
    let (sink, mut conv) = (Rec::default(), Conversation::new("c1".into()));
    run_turn(&mut conv, say("x"), &c, &OpenAiChat, &http(), &Runner::default(), &sink, never()).await;
    assert!(!conv.cost_known, "the cap says it cannot hold rather than reading $0");
}

#[tokio::test]
async fn a_server_side_fallback_is_priced_at_the_model_that_served_it() {
    let s = format!("{}{}{}", a_start("claude-opus-4-8", 0), a_text(0, "x"), a_end("end_turn"));
    let m = mock(vec![sse(&s)]).await;
    let (sink, mut conv) = (Rec::default(), Conversation::new("c1".into()));
    let mut c = cfg(&m.url, "claude-opus-5-5", listed());
    c.ctx.official = true; // list prices are for the provider's own API
    run_turn(&mut conv, say("x"), &c, &Anthropic, &http(), &Runner::default(), &sink, never()).await;
    // Opus 4.8: $5 in, $6.25 cache write, $25 out
    let want = (100.0 * 5.0 + 50.0 * 6.25 + 20.0 * 25.0) / 1e6;
    assert!((conv.spent_usd - want).abs() < 1e-12, "{} vs {want}", conv.spent_usd);
}

#[tokio::test]
async fn a_provider_error_never_shows_the_key() {
    let echo = Scripted { status: 400, headers: vec![], chunks: vec![(br#"{"error":{"message":"bad header x-api-key: sk-test-never-logged"}}"#.to_vec(), 0)], hang: false };
    let m = mock(vec![echo]).await;
    let sink = Rec::default();
    run_turn(&mut Conversation::new("c1".into()), say("x"), &cfg(&m.url, "claude-opus-5-5", listed()), &Anthropic, &http(), &Runner::default(), &sink, never()).await;
    let evs = sink.events.lock().unwrap().clone();
    let msg = evs.iter().find_map(|e| if let Event::Error { message, .. } = e { Some(message.clone()) } else { None }).unwrap();
    assert!(!msg.contains("sk-test"), "{msg}");
    assert!(msg.contains("[key]"));
}

#[tokio::test]
async fn a_server_that_never_answers_times_out() {
    // accepts the connection, reads the request, never sends a header
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    tokio::spawn(async move {
        let mut socks = vec![];
        while let Ok((s, _)) = listener.accept().await {
            socks.push(s); // held open, silent
        }
    });
    let mut c = cfg(&url, "claude-opus-5-5", listed());
    c.idle = Duration::from_millis(200);
    let sink = Rec::default();
    let t0 = std::time::Instant::now();
    run_turn(&mut Conversation::new("c1".into()), say("x"), &c, &Anthropic, &http(), &Runner::default(), &sink, never()).await;
    assert_eq!(sink.stop(), "error");
    assert!(t0.elapsed() < Duration::from_secs(15), "{:?}", t0.elapsed());
    assert!(sink.events.lock().unwrap().iter().any(|e| matches!(e, Event::Error { code, .. } if code == "timedOut")));
}

#[tokio::test]
async fn a_reply_past_the_size_cap_is_refused() {
    let mut body = a_start("claude-opus-5-5", 0);
    body.push_str("event: content_block_start\ndata: {\"type\":\"content_block_start\",\"index\":0,\"content_block\":{\"type\":\"text\",\"text\":\"\"}}\n\n");
    let delta = format!("event: content_block_delta\ndata: {{\"type\":\"content_block_delta\",\"index\":0,\"delta\":{{\"type\":\"text_delta\",\"text\":\"{}\"}}}}\n\n", "a".repeat(1 << 20));
    let chunks: Vec<(Vec<u8>, u64)> = std::iter::once((body.into_bytes(), 0)).chain((0..34).map(|_| (delta.clone().into_bytes(), 0))).collect();
    let m = mock(vec![Scripted { status: 200, headers: vec![], chunks, hang: false }]).await;
    let sink = Rec::default();
    run_turn(&mut Conversation::new("c1".into()), say("x"), &cfg(&m.url, "claude-opus-5-5", listed()), &Anthropic, &http(), &Runner::default(), &sink, never()).await;
    assert!(sink.events.lock().unwrap().iter().any(|e| matches!(e, Event::Error { code, message } if code == "badStream" && message.contains("bytes"))));
}
