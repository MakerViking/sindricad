//! The Anthropic Messages API (`POST /v1/messages`, streamed), raw HTTP: there
//! is no official Rust SDK. Shapes follow the claude-api reference as of
//! 2026-11 (API version 2026-10-21).
//!
//! Caching: one explicit breakpoint on the system block caches tools + system
//! (both static per app version), and top-level automatic caching covers the
//! growing conversation. Nothing per-request sits in front of the history (no
//! time, no document), so from the second request `cache_read_input_tokens`
//! should be the whole prior prefix. Zero there means something broke it.
//!
//! App notices go in as mid-conversation `system` messages on the models that
//! take them (the operator channel, after the cached history), never into the
//! top-level system prompt.

use serde_json::{json, Map, Value};

use super::sse::SseEvent;
use super::wire::*;

pub const API_VERSION: &str = "2026-10-21";
pub const FALLBACK_BETA: &str = "server-side-fallback-2026-07-01";
#[cfg(test)]
const DEFAULT_BASE: &str = "https://api.anthropic.com";

pub struct Anthropic;

/// Models on adaptive thinking with `output_config.effort` (Claude 4.6 and
/// later). Older ids get neither field: Haiku 4.5 rejects effort.
fn modern(model: &str) -> bool {
    [
        "claude-opus-5", "claude-opus-4-8", "claude-opus-4-7", "claude-opus-4-6", "claude-sonnet-5",
        "claude-sonnet-4-6", "claude-fable-5", "claude-mythos-5", "claude-haiku-5",
    ]
    .iter()
    .any(|p| model.starts_with(p))
}

/// Mid-conversation `role: "system"` messages: Opus 5 / 5.5 / 5.6 / 4.8, Fable
/// and Mythos 5.x, Sonnet 5.5 / 5.6, Haiku 5.5. NOT Sonnet 5 (a 400).
pub fn takes_system_messages(model: &str) -> bool {
    if model == "claude-sonnet-5" || model.starts_with("claude-sonnet-5-2") {
        return false;
    }
    ["claude-opus-5", "claude-opus-4-8", "claude-fable-5", "claude-mythos-5", "claude-sonnet-5-5", "claude-sonnet-5-6", "claude-haiku-5-5"]
        .iter()
        .any(|p| model.starts_with(p))
}

/// Server-side refusal fallbacks (`fallbacks: "default"`): the models the
/// reference says to opt in by default. Haiku 5.5 has none.
fn takes_fallbacks(model: &str) -> bool {
    model == "claude-opus-5" || ["claude-opus-5-5", "claude-opus-5-6", "claude-sonnet-5-5", "claude-sonnet-5-6", "claude-fable-5"].iter().any(|p| model.starts_with(p))
}

/// Opus 5.6 can ignore a system message that does not open by saying what it is
/// (the mid-conversation system message guide gives this wording).
const NOTICE_INTRO: &str = "This app received the following while you were working.";

impl Wire for Anthropic {
    fn request(&self, history: &[Value], ctx: &RequestCtx) -> HttpRequest {
        let tools: Vec<Value> = ctx
            .tools
            .iter()
            .map(|t| {
                let mut o = Map::new();
                o.insert("name".into(), json!(t.name));
                o.insert("description".into(), json!(t.description));
                o.insert("input_schema".into(), t.schema.clone());
                // Fragments arrive as generated rather than buffered; the app's
                // own validator (validate.ts) checks every input regardless, and
                // a truncated one is caught by the stop reason (turn.rs). Only
                // on the real API: a proxy may reject the field.
                if ctx.official {
                    o.insert("eager_input_streaming".into(), json!(true));
                }
                Value::Object(o)
            })
            .collect();
        let mut body = json!({
            "model": ctx.model,
            "max_tokens": ctx.max_output_tokens,
            "stream": true,
            "system": [{ "type": "text", "text": ctx.system, "cache_control": { "type": "ephemeral" } }],
            "tools": tools,
            "tool_choice": { "type": "auto" },
            "messages": history,
            "cache_control": { "type": "ephemeral" },
        });
        let mut headers = vec![
            ("content-type".to_string(), "application/json".to_string()),
            ("anthropic-version".to_string(), API_VERSION.to_string()),
        ];
        if let Some(k) = &ctx.key {
            headers.push(("x-api-key".to_string(), k.clone()));
        }
        if modern(&ctx.model) {
            body["thinking"] = json!({ "type": "adaptive" });
            if let Some(e) = &ctx.effort {
                body["output_config"] = json!({ "effort": e });
            }
        }
        if ctx.official && takes_fallbacks(&ctx.model) {
            body["fallbacks"] = json!("default");
            headers.push(("anthropic-beta".to_string(), FALLBACK_BETA.to_string()));
        }
        HttpRequest { url: join(&ctx.base_url, "v1/messages"), headers, body }
    }

    fn parser(&self) -> Box<dyn StreamParser> {
        Box::new(Parser::default())
    }

    fn user_text(&self, text: &str) -> Vec<Value> {
        vec![json!({ "role": "user", "content": [{ "type": "text", "text": text }] })]
    }

    fn notices(&self, notes: &[String], model: &str) -> Vec<Value> {
        if notes.is_empty() {
            return vec![];
        }
        let text = notes.join("\n");
        if model.starts_with("claude-opus-5-6") {
            vec![json!({ "role": "system", "content": format!("{NOTICE_INTRO}\n{text}") })]
        } else if takes_system_messages(model) {
            vec![json!({ "role": "system", "content": text })]
        } else {
            vec![json!({ "role": "user", "content": [{ "type": "text", "text": format!("[SindriCAD note] {text}") }] })]
        }
    }

    fn tool_results(&self, results: &[ToolOutcome]) -> Vec<Value> {
        // ALL results in ONE user message: split across several, the model
        // learns to stop calling tools in parallel.
        let blocks: Vec<Value> = results
            .iter()
            .map(|r| {
                let mut b = json!({ "type": "tool_result", "tool_use_id": r.id, "content": r.content });
                if r.is_error {
                    b["is_error"] = json!(true);
                }
                b
            })
            .collect();
        vec![json!({ "role": "user", "content": blocks })]
    }
}

#[derive(Default)]
struct Parser {
    /// by the provider's block index: a map, never a vector sized from that
    /// number (a hostile index of 10^12 would abort the whole app on allocation)
    blocks: std::collections::BTreeMap<usize, Value>,
    /// tool_use input as it streams, per block index
    json_buf: std::collections::HashMap<usize, String>,
    stop: Option<Stop>,
    usage: Usage,
    model: Option<String>,
    started: bool,
    finished: bool,
}

fn u(v: &Value, k: &str) -> Option<u64> {
    v.get(k).and_then(Value::as_u64)
}

impl Parser {
    fn read_usage(&mut self, usage: &Value) {
        if let Some(n) = u(usage, "input_tokens") {
            self.usage.input = n;
        }
        if let Some(n) = u(usage, "output_tokens") {
            self.usage.output = n;
        }
        if let Some(n) = u(usage, "cache_read_input_tokens") {
            self.usage.cache_read = n;
        }
        if let Some(n) = u(usage, "cache_creation_input_tokens") {
            self.usage.cache_write = n;
        }
    }

    /// The block index of an event, refused past MAX_BLOCKS: no real reply
    /// has more than a few dozen blocks.
    fn index(v: &Value) -> Result<usize, WireError> {
        match v["index"].as_u64() {
            Some(i) if i < MAX_BLOCKS as u64 => Ok(i as usize),
            Some(_) => Err(WireError::new("badStream", "the provider sent a block index no reply has")),
            None => Ok(0),
        }
    }
}

/// More content blocks than any reply has (a reply is a handful of text,
/// thinking and tool_use blocks).
pub const MAX_BLOCKS: usize = 4096;

impl StreamParser for Parser {
    fn usage_so_far(&self) -> Usage {
        self.usage
    }

    fn feed(&mut self, ev: &SseEvent) -> Result<Vec<Piece>, WireError> {
        let v: Value = serde_json::from_str(&ev.data)
            .map_err(|e| WireError::new("badStream", format!("the provider sent an event that is not JSON ({e})")))?;
        let kind = v.get("type").and_then(Value::as_str).unwrap_or(ev.event.as_deref().unwrap_or(""));
        let mut out = Vec::new();
        match kind {
            "message_start" => {
                self.started = true;
                let m = &v["message"];
                self.model = m.get("model").and_then(Value::as_str).map(str::to_string);
                if let Some(us) = m.get("usage") {
                    self.read_usage(us);
                }
            }
            "content_block_start" => {
                let i = Self::index(&v)?;
                let mut block = v["content_block"].clone();
                if block.get("type").and_then(Value::as_str) == Some("tool_use") {
                    self.json_buf.insert(i, String::new());
                }
                if let Some(t) = block.get("text").and_then(Value::as_str) {
                    if !t.is_empty() {
                        out.push(Piece::Text(t.to_string()));
                    }
                }
                if block.is_null() {
                    block = json!({});
                }
                self.blocks.insert(i, block);
            }
            "content_block_delta" => {
                let i = Self::index(&v)?;
                let d = &v["delta"];
                let dt = d.get("type").and_then(Value::as_str).unwrap_or("");
                if dt == "input_json_delta" {
                    let part = d.get("partial_json").and_then(Value::as_str).unwrap_or("");
                    self.json_buf.entry(i).or_default().push_str(part);
                } else if let Some(block) = self.blocks.get_mut(&i) {
                    match dt {
                        "text_delta" => {
                            let t = d.get("text").and_then(Value::as_str).unwrap_or("");
                            append_str(block, "text", t);
                            out.push(Piece::Text(t.to_string()));
                        }
                        "thinking_delta" => append_str(block, "thinking", d.get("thinking").and_then(Value::as_str).unwrap_or("")),
                        "signature_delta" => append_str(block, "signature", d.get("signature").and_then(Value::as_str).unwrap_or("")),
                        "citations_delta" => {
                            if let Some(c) = d.get("citation") {
                                let arr = block.as_object_mut().map(|o| o.entry("citations").or_insert_with(|| json!([])));
                                if let Some(Value::Array(a)) = arr {
                                    a.push(c.clone());
                                }
                            }
                        }
                        _ => {}
                    }
                }
            }
            "content_block_stop" => {
                let i = Self::index(&v)?;
                if let Some(raw) = self.json_buf.get(&i).cloned() {
                    if let Some(block) = self.blocks.get_mut(&i) {
                        // A block that did not parse is echoed with an empty
                        // input (the call is answered INVALID_JSON, never run);
                        // the raw text is kept for that answer.
                        block["input"] = parse_args(&raw).unwrap_or_else(|_| json!({}));
                    }
                }
            }
            "message_delta" => {
                let d = &v["delta"];
                if let Some(sr) = d.get("stop_reason").and_then(Value::as_str) {
                    let details = d.get("stop_details").or_else(|| v.get("stop_details"));
                    self.stop = Some(match sr {
                        "end_turn" | "stop_sequence" => Stop::EndTurn,
                        "tool_use" => Stop::ToolUse,
                        "max_tokens" => Stop::MaxTokens,
                        "pause_turn" => Stop::PauseTurn,
                        "refusal" => Stop::Refusal {
                            category: details.and_then(|s| s.get("category")).and_then(Value::as_str).map(str::to_string),
                            text: details.and_then(|s| s.get("explanation")).and_then(Value::as_str).map(str::to_string),
                        },
                        other => Stop::Other(other.to_string()),
                    });
                }
                if let Some(us) = v.get("usage") {
                    self.read_usage(us);
                }
            }
            "message_stop" => self.finished = true,
            "error" => {
                let e = &v["error"];
                let t = e.get("type").and_then(Value::as_str).unwrap_or("error");
                let code = match t {
                    "overloaded_error" => "overloaded",
                    "rate_limit_error" => "rateLimited",
                    "api_error" => "providerError",
                    "invalid_request_error" => "badRequest",
                    "authentication_error" | "permission_error" => "keyRefused",
                    _ => "providerError",
                };
                let msg = e.get("message").and_then(Value::as_str).unwrap_or("the provider reported an error mid-stream");
                return Err(WireError::new(code, msg.chars().take(400).collect::<String>()));
            }
            _ => {} // ping, and whatever a newer API adds
        }
        Ok(out)
    }

    fn finish(self: Box<Self>) -> Result<Reply, WireError> {
        if !self.started || !self.finished {
            return Err(WireError::new("incomplete", "the reply stream ended before the reply did"));
        }
        let raw_texts: std::collections::HashMap<usize, String> = self.json_buf.clone();
        let usage_seen = self.started;
        let mut blocks: Vec<(usize, Value)> = self.blocks.into_iter().collect();

        // A refusal mid-output that fell back to another model marks the switch
        // with a `fallback` block. Before the LAST one, thinking and tool_use
        // blocks (and anything unrecognised) are left out of the echo; the
        // fallback block itself stays exactly where it was (the API validates
        // thinking around it by position). Text before it echoes normally.
        if let Some(last_fb) = blocks.iter().rposition(|(_, b)| btype(b) == "fallback") {
            let mut k = 0;
            blocks.retain(|(_, b)| {
                let keep = k >= last_fb || matches!(btype(b), "text" | "fallback");
                k += 1;
                keep
            });
        }

        let mut calls = Vec::new();
        for (i, b) in &blocks {
            if btype(b) == "tool_use" {
                let id = b.get("id").and_then(Value::as_str).unwrap_or("").to_string();
                let name = b.get("name").and_then(Value::as_str).unwrap_or("").to_string();
                let input = match raw_texts.get(i) {
                    Some(raw) => parse_args(raw),
                    None => Ok(b.get("input").cloned().unwrap_or_else(|| json!({}))),
                };
                calls.push(ToolCall { id, name, input });
            }
        }
        let content: Vec<Value> = blocks.into_iter().map(|(_, b)| b).collect();
        let stop = self.stop.unwrap_or(Stop::Other("none".into()));
        // A refusal is never appended (turn.rs): the partial is discarded.
        Ok(Reply {
            items: vec![json!({ "role": "assistant", "content": content })],
            calls,
            stop,
            usage: self.usage,
            usage_seen,
            model: self.model,
        })
    }
}

fn btype(b: &Value) -> &str {
    b.get("type").and_then(Value::as_str).unwrap_or("")
}

fn append_str(block: &mut Value, key: &str, s: &str) {
    if let Some(o) = block.as_object_mut() {
        let cur = o.get(key).and_then(Value::as_str).unwrap_or("").to_string();
        o.insert(key.to_string(), Value::String(cur + s));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::assistant::sse::SseDecoder;

    pub fn run(stream: &str, cuts: &[usize]) -> (Vec<Piece>, Result<Reply, WireError>) {
        let mut d = SseDecoder::new();
        let mut p: Box<dyn StreamParser> = Box::new(Parser::default());
        let bytes = stream.as_bytes();
        let mut pieces = Vec::new();
        let mut at = 0;
        let mut bounds: Vec<usize> = cuts.to_vec();
        bounds.push(bytes.len());
        for b in bounds {
            for ev in d.push(&bytes[at..b]).unwrap() {
                match p.feed(&ev) {
                    Ok(ps) => pieces.extend(ps),
                    Err(e) => return (pieces, Err(e)),
                }
            }
            at = b;
        }
        for ev in d.finish() {
            if let Err(e) = p.feed(&ev) {
                return (pieces, Err(e));
            }
        }
        (pieces, p.finish())
    }

    pub const TOOL_STREAM: &str = include_str!("fixtures/anthropic_tool_use.sse");

    #[test]
    fn a_tool_call_split_across_chunks_arrives_whole() {
        let (_, whole) = run(TOOL_STREAM, &[]);
        let whole = whole.unwrap();
        assert_eq!(whole.stop, Stop::ToolUse);
        assert_eq!(whole.calls.len(), 1);
        assert_eq!(whole.calls[0].name, "doc_read");
        assert_eq!(whole.calls[0].input, Ok(json!({"detail": "full"})));
        assert_eq!(whole.usage, Usage { input: 12, output: 40, cache_read: 3000, cache_write: 20 });
        assert_eq!(whole.model.as_deref(), Some("claude-opus-5-5"));
        // the thinking block is echoed whole, signature included
        let content = &whole.items[0]["content"];
        assert_eq!(content[0]["type"], "thinking");
        assert_eq!(content[0]["signature"], "sigAB");
        assert_eq!(content[1]["text"], "Let me look.");
        assert_eq!(content[2]["input"], json!({"detail": "full"}));
        // every byte split gives the same reply
        for cut in (1..TOOL_STREAM.len()).step_by(7) {
            let (_, r) = run(TOOL_STREAM, &[cut]);
            let r = r.unwrap();
            assert_eq!(r.calls, whole.calls, "cut {cut}");
            assert_eq!(r.items, whole.items, "cut {cut}");
        }
    }

    #[test]
    fn text_streams_as_pieces() {
        let (pieces, _) = run(TOOL_STREAM, &[]);
        assert_eq!(pieces, vec![Piece::Text("Let me ".into()), Piece::Text("look.".into())]);
    }

    #[test]
    fn a_hostile_block_index_is_refused_not_allocated() {
        // before the fix this aborted the process (a 32 TB Vec resize)
        let s = "event: message_start\ndata: {\"type\":\"message_start\",\"message\":{\"usage\":{}}}\n\n\
event: content_block_start\ndata: {\"type\":\"content_block_start\",\"index\":1000000000000,\"content_block\":{\"type\":\"text\",\"text\":\"\"}}\n\n";
        assert_eq!(run(s, &[]).1.unwrap_err().code, "badStream");
        let s = s.replace("1000000000000", "18446744073709551615");
        assert_eq!(run(&s, &[]).1.unwrap_err().code, "badStream");
    }

    #[test]
    fn usage_so_far_survives_a_broken_stream() {
        let cut = TOOL_STREAM.find("event: message_delta").unwrap();
        let mut d = SseDecoder::new();
        let mut p: Box<dyn StreamParser> = Box::new(Parser::default());
        for ev in d.push(TOOL_STREAM[..cut].as_bytes()).unwrap() {
            p.feed(&ev).unwrap();
        }
        assert_eq!(p.usage_so_far(), Usage { input: 12, output: 1, cache_read: 3000, cache_write: 20 });
    }

    #[test]
    fn a_refusal_carries_its_category() {
        let s = "event: message_start\ndata: {\"type\":\"message_start\",\"message\":{\"model\":\"claude-opus-5-5\",\"usage\":{\"input_tokens\":5,\"output_tokens\":0}}}\n\n\
event: message_delta\ndata: {\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"refusal\",\"stop_details\":{\"type\":\"refusal\",\"category\":\"cyber\",\"explanation\":\"no\"}},\"usage\":{\"output_tokens\":0}}\n\n\
event: message_stop\ndata: {\"type\":\"message_stop\"}\n\n";
        let r = run(s, &[]).1.unwrap();
        assert_eq!(r.stop, Stop::Refusal { category: Some("cyber".into()), text: Some("no".into()) });
    }

    #[test]
    fn an_error_mid_stream_is_an_error_not_a_reply() {
        let s = "event: message_start\ndata: {\"type\":\"message_start\",\"message\":{\"usage\":{}}}\n\n\
event: content_block_start\ndata: {\"type\":\"content_block_start\",\"index\":0,\"content_block\":{\"type\":\"text\",\"text\":\"\"}}\n\n\
event: error\ndata: {\"type\":\"error\",\"error\":{\"type\":\"overloaded_error\",\"message\":\"Overloaded\"}}\n\n";
        let (_, r) = run(s, &[]);
        assert_eq!(r.unwrap_err(), WireError::new("overloaded", "Overloaded"));
    }

    #[test]
    fn a_stream_that_stops_early_is_incomplete() {
        let cut = TOOL_STREAM.find("event: message_delta").unwrap();
        let (_, r) = run(&TOOL_STREAM[..cut], &[]);
        assert_eq!(r.unwrap_err().code, "incomplete");
    }

    #[test]
    fn a_broken_tool_input_is_answered_not_run() {
        let s = TOOL_STREAM.replace(r#"\"full\"}"#, r#"\"full\""#);
        let r = run(&s, &[]).1.unwrap();
        assert!(r.calls[0].input.is_err());
        assert_eq!(r.items[0]["content"][2]["input"], json!({}));
    }

    #[test]
    fn before_a_mid_output_fallback_thinking_and_tool_use_are_left_out() {
        let s = "event: message_start\ndata: {\"type\":\"message_start\",\"message\":{\"model\":\"claude-opus-4-8\",\"usage\":{}}}\n\n\
event: content_block_start\ndata: {\"type\":\"content_block_start\",\"index\":0,\"content_block\":{\"type\":\"thinking\",\"thinking\":\"\",\"signature\":\"s\"}}\n\n\
event: content_block_start\ndata: {\"type\":\"content_block_start\",\"index\":1,\"content_block\":{\"type\":\"text\",\"text\":\"partial\"}}\n\n\
event: content_block_start\ndata: {\"type\":\"content_block_start\",\"index\":2,\"content_block\":{\"type\":\"tool_use\",\"id\":\"t0\",\"name\":\"doc_read\",\"input\":{}}}\n\n\
event: content_block_stop\ndata: {\"type\":\"content_block_stop\",\"index\":2}\n\n\
event: content_block_start\ndata: {\"type\":\"content_block_start\",\"index\":3,\"content_block\":{\"type\":\"fallback\",\"from\":{\"model\":\"claude-opus-5-5\"},\"to\":{\"model\":\"claude-opus-4-8\"}}}\n\n\
event: content_block_start\ndata: {\"type\":\"content_block_start\",\"index\":4,\"content_block\":{\"type\":\"text\",\"text\":\"after\"}}\n\n\
event: message_delta\ndata: {\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"end_turn\"},\"usage\":{\"output_tokens\":9}}\n\n\
event: message_stop\ndata: {\"type\":\"message_stop\"}\n\n";
        let r = run(s, &[]).1.unwrap();
        let types: Vec<&str> = r.items[0]["content"].as_array().unwrap().iter().map(|b| b["type"].as_str().unwrap()).collect();
        assert_eq!(types, vec!["text", "fallback", "text"]);
        assert!(r.calls.is_empty(), "a tool call before the switch is not run");
    }

    fn ctx(official: bool, model: &str) -> RequestCtx {
        RequestCtx {
            base_url: DEFAULT_BASE.into(),
            model: model.into(),
            effort: Some("medium".into()),
            max_output_tokens: 64000,
            system: "SYS".into(),
            tools: vec![ToolSpec { name: "doc_read".into(), description: "d".into(), schema: json!({"type":"object"}) }],
            key: Some("k-test".into()),
            official,
            conversation_id: "c1".into(),
        }
    }

    #[test]
    fn the_request_caches_tools_and_system_and_the_conversation() {
        let r = Anthropic.request(&[json!({"role":"user","content":"hi"})], &ctx(true, "claude-opus-5-5"));
        assert_eq!(r.url, "https://api.anthropic.com/v1/messages");
        assert_eq!(r.body["system"][0]["cache_control"], json!({"type":"ephemeral"}));
        assert_eq!(r.body["cache_control"], json!({"type":"ephemeral"}));
        assert_eq!(r.body["thinking"], json!({"type":"adaptive"}));
        assert_eq!(r.body["output_config"], json!({"effort":"medium"}));
        assert_eq!(r.body["tool_choice"], json!({"type":"auto"}));
        assert_eq!(r.body["fallbacks"], json!("default"));
        assert_eq!(r.body["tools"][0]["eager_input_streaming"], json!(true));
        assert!(r.body.get("temperature").is_none());
        assert!(r.headers.iter().any(|(k, v)| k == "anthropic-version" && v == API_VERSION));
        assert!(r.headers.iter().any(|(k, v)| k == "anthropic-beta" && v == FALLBACK_BETA));
        // the key is a header, never part of the body
        assert!(!r.body.to_string().contains("k-test"));
    }

    #[test]
    fn the_5_6_models_get_thinking_effort_and_fallbacks() {
        for m in ["claude-opus-5-6", "claude-sonnet-5-6"] {
            let r = Anthropic.request(&[], &ctx(true, m));
            assert_eq!(r.body["thinking"], json!({"type":"adaptive"}), "{m}");
            assert_eq!(r.body["output_config"], json!({"effort":"medium"}), "{m}");
            assert_eq!(r.body["fallbacks"], json!("default"), "{m}");
            assert!(r.headers.iter().any(|(k, v)| k == "anthropic-beta" && v == FALLBACK_BETA), "{m}");
        }
    }

    #[test]
    fn a_proxy_gets_no_beta_fields_and_old_models_no_effort() {
        let r = Anthropic.request(&[], &ctx(false, "claude-opus-5-5"));
        assert!(r.body.get("fallbacks").is_none());
        assert!(r.body["tools"][0].get("eager_input_streaming").is_none());
        let r = Anthropic.request(&[], &ctx(true, "claude-haiku-4-5"));
        assert!(r.body.get("output_config").is_none());
        assert!(r.body.get("thinking").is_none());
        assert!(r.body.get("fallbacks").is_none());
    }

    #[test]
    fn notices_use_the_system_channel_where_the_model_has_one() {
        let n = Anthropic.notices(&["doc changed".into()], "claude-opus-5-5");
        assert_eq!(n, vec![json!({"role":"system","content":"doc changed"})]);
        let n = Anthropic.notices(&["doc changed".into()], "claude-sonnet-5-6");
        assert_eq!(n, vec![json!({"role":"system","content":"doc changed"})]);
        // Opus 5.6 needs the line that introduces the text
        let n = Anthropic.notices(&["doc changed".into()], "claude-opus-5-6");
        assert_eq!(n, vec![json!({"role":"system","content":format!("{NOTICE_INTRO}\ndoc changed")})]);
        let n = Anthropic.notices(&["doc changed".into()], "claude-sonnet-5");
        assert_eq!(n[0]["role"], "user");
        assert!(Anthropic.notices(&[], "claude-opus-5-5").is_empty());
    }

    #[test]
    fn all_tool_results_go_in_one_user_message() {
        let r = Anthropic.tool_results(&[
            ToolOutcome { id: "a".into(), content: "1".into(), is_error: false },
            ToolOutcome { id: "b".into(), content: "2".into(), is_error: true },
        ]);
        assert_eq!(r.len(), 1);
        assert_eq!(r[0]["content"][1], json!({"type":"tool_result","tool_use_id":"b","content":"2","is_error":true}));
        assert!(r[0]["content"][0].get("is_error").is_none());
    }
}
