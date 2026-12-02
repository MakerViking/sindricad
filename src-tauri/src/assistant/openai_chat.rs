//! OpenAI Chat Completions (`POST {base}/chat/completions`, streamed): OpenAI,
//! OpenRouter, Ollama (`/v1`), LM Studio, llama.cpp's server, vLLM. Shapes
//! checked against developers.openai.com on 2026-12-02.
//!
//! The servers differ in small ways that matter:
//! - Ollama ignores `max_completion_tokens` (Go drops unknown fields), so a
//!   request with only that field runs with NO limit. OpenAI wants it (and
//!   rejects `max_tokens` on reasoning models). So: OpenAI gets
//!   `max_completion_tokens`, everyone else `max_tokens`.
//! - OpenAI reads the system prompt as `developer`; local servers know `system`.
//! - OpenRouter keeps HTTP 200 on a mid-stream failure: `finish_reason:
//!   "error"` plus a top-level `error`. Its usage chunk has one choice, not none.
//! - Keep-alive comment lines are handled by the SSE decoder.

use std::collections::BTreeMap;

use serde_json::{json, Value};

use super::sse::SseEvent;
use super::wire::*;

pub struct OpenAiChat;

impl Wire for OpenAiChat {
    fn request(&self, history: &[Value], ctx: &RequestCtx) -> HttpRequest {
        let tools: Vec<Value> = ctx
            .tools
            .iter()
            .map(|t| json!({ "type": "function", "function": { "name": t.name, "description": t.description, "parameters": t.schema } }))
            .collect();
        let system_role = if ctx.official { "developer" } else { "system" };
        let mut messages = Vec::with_capacity(history.len() + 1);
        messages.push(json!({ "role": system_role, "content": ctx.system }));
        messages.extend(history.iter().cloned());
        let mut body = json!({
            "model": ctx.model,
            "stream": true,
            "stream_options": { "include_usage": true },
            "messages": messages,
            "tools": tools,
        });
        if ctx.official {
            body["max_completion_tokens"] = json!(ctx.max_output_tokens);
            body["tool_choice"] = json!("auto");
            body["prompt_cache_key"] = json!(ctx.conversation_id);
        } else {
            body["max_tokens"] = json!(ctx.max_output_tokens);
        }
        if let Some(e) = &ctx.effort {
            body["reasoning_effort"] = json!(e);
        }
        let mut headers = vec![("content-type".to_string(), "application/json".to_string())];
        if let Some(k) = &ctx.key {
            headers.push(("authorization".to_string(), format!("Bearer {k}")));
        }
        HttpRequest { url: join(&ctx.base_url, "chat/completions"), headers, body }
    }

    fn parser(&self) -> Box<dyn StreamParser> {
        Box::new(Parser::default())
    }

    fn user_text(&self, text: &str) -> Vec<Value> {
        vec![json!({ "role": "user", "content": text })]
    }

    fn notices(&self, notes: &[String], _model: &str) -> Vec<Value> {
        if notes.is_empty() {
            return vec![];
        }
        vec![json!({ "role": "user", "content": format!("[SindriCAD note] {}", notes.join("\n")) })]
    }

    fn tool_results(&self, results: &[ToolOutcome]) -> Vec<Value> {
        results.iter().map(|r| json!({ "role": "tool", "tool_call_id": r.id, "content": r.content })).collect()
    }
}

#[derive(Default)]
struct Call {
    id: Option<String>,
    name: String,
    args: String,
}

#[derive(Default)]
struct Parser {
    text: String,
    refusal: String,
    calls: BTreeMap<u64, Call>,
    finish: Option<String>,
    usage: Usage,
    model: Option<String>,
    done: bool,
    usage_seen: bool,
}

impl StreamParser for Parser {
    fn usage_so_far(&self) -> Usage {
        self.usage
    }

    fn feed(&mut self, ev: &SseEvent) -> Result<Vec<Piece>, WireError> {
        if ev.data.trim() == "[DONE]" {
            self.done = true;
            return Ok(vec![]);
        }
        let v: Value = serde_json::from_str(&ev.data)
            .map_err(|e| WireError::new("badStream", format!("the provider sent a chunk that is not JSON ({e})")))?;
        if let Some(e) = v.get("error").filter(|e| !e.is_null()) {
            let msg = e.get("message").and_then(Value::as_str).or_else(|| e.as_str()).unwrap_or("the provider reported an error mid-stream");
            return Err(WireError::new("providerError", msg.chars().take(400).collect::<String>()));
        }
        if self.model.is_none() {
            self.model = v.get("model").and_then(Value::as_str).map(str::to_string);
        }
        if let Some(us) = v.get("usage").filter(|u| u.is_object()) {
            self.usage_seen = true;
            let n = |p: &str| us.pointer(p).and_then(Value::as_u64).unwrap_or(0);
            let prompt = n("/prompt_tokens");
            let cached = n("/prompt_tokens_details/cached_tokens");
            let written = n("/prompt_tokens_details/cache_write_tokens");
            self.usage = Usage {
                input: prompt.saturating_sub(cached).saturating_sub(written),
                output: n("/completion_tokens"),
                cache_read: cached,
                cache_write: written,
            };
        }
        let mut out = Vec::new();
        if let Some(choice) = v.get("choices").and_then(Value::as_array).and_then(|c| c.first()) {
            let d = &choice["delta"];
            if let Some(t) = d.get("content").and_then(Value::as_str) {
                if !t.is_empty() {
                    self.text.push_str(t);
                    out.push(Piece::Text(t.to_string()));
                }
            }
            if let Some(r) = d.get("refusal").and_then(Value::as_str) {
                self.refusal.push_str(r);
            }
            if let Some(tcs) = d.get("tool_calls").and_then(Value::as_array) {
                for (k, tc) in tcs.iter().enumerate() {
                    // keyed on `index`: only the first fragment of a call
                    // carries its id and name
                    let idx = tc.get("index").and_then(Value::as_u64).unwrap_or(k as u64);
                    let c = self.calls.entry(idx).or_default();
                    if let Some(id) = tc.get("id").and_then(Value::as_str) {
                        if !id.is_empty() {
                            c.id = Some(id.to_string());
                        }
                    }
                    if let Some(f) = tc.get("function") {
                        if let Some(n) = f.get("name").and_then(Value::as_str) {
                            c.name.push_str(n);
                        }
                        if let Some(a) = f.get("arguments").and_then(Value::as_str) {
                            c.args.push_str(a);
                        }
                    }
                }
            }
            if let Some(f) = choice.get("finish_reason").and_then(Value::as_str) {
                if f == "error" {
                    return Err(WireError::new("providerError", "the provider ended the reply with an error"));
                }
                self.finish = Some(f.to_string());
            }
        }
        Ok(out)
    }

    fn finish(self: Box<Self>) -> Result<Reply, WireError> {
        let Some(finish) = self.finish.clone() else {
            return Err(WireError::new("incomplete", "the reply stream ended before the reply did"));
        };
        let calls: Vec<ToolCall> = self
            .calls
            .into_iter()
            .map(|(i, c)| ToolCall { id: c.id.unwrap_or_else(|| format!("call_{i}")), name: c.name, input: parse_args(&c.args) })
            .collect();
        let mut msg = json!({ "role": "assistant", "content": if self.text.is_empty() { Value::Null } else { json!(self.text) } });
        if !calls.is_empty() {
            msg["tool_calls"] = Value::Array(
                calls
                    .iter()
                    .map(|c| {
                        let args = match &c.input {
                            Ok(v) => v.to_string(),
                            Err(raw) => raw.clone(),
                        };
                        json!({ "id": c.id, "type": "function", "function": { "name": c.name, "arguments": args } })
                    })
                    .collect(),
            );
        }
        let stop = if !self.refusal.is_empty() {
            Stop::Refusal { category: None, text: Some(self.refusal.clone()) }
        } else {
            match finish.as_str() {
                "stop" => Stop::EndTurn,
                "tool_calls" | "function_call" => Stop::ToolUse,
                "length" => Stop::MaxTokens,
                "content_filter" => Stop::Refusal { category: Some("content_filter".into()), text: None },
                other => Stop::Other(other.to_string()),
            }
        };
        // Some servers say "stop" with tool calls in the message.
        let stop = if stop == Stop::EndTurn && !calls.is_empty() { Stop::ToolUse } else { stop };
        let _ = self.done;
        Ok(Reply { items: vec![msg], calls, stop, usage: self.usage, usage_seen: self.usage_seen, model: self.model })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::assistant::sse::SseDecoder;

    fn run(stream: &str, cut: Option<usize>) -> (Vec<Piece>, Result<Reply, WireError>) {
        let mut d = SseDecoder::new();
        let mut p: Box<dyn StreamParser> = Box::new(Parser::default());
        let b = stream.as_bytes();
        let parts: Vec<&[u8]> = match cut {
            Some(c) => vec![&b[..c], &b[c..]],
            None => vec![b],
        };
        let mut pieces = Vec::new();
        for part in parts {
            for ev in d.push(part).unwrap() {
                match p.feed(&ev) {
                    Ok(x) => pieces.extend(x),
                    Err(e) => return (pieces, Err(e)),
                }
            }
        }
        for ev in d.finish() {
            if let Err(e) = p.feed(&ev) {
                return (pieces, Err(e));
            }
        }
        (pieces, p.finish())
    }

    const TOOLS: &str = include_str!("fixtures/openai_chat_tool_calls.sse");

    #[test]
    fn two_tool_calls_split_across_chunks_arrive_whole() {
        let (pieces, r) = run(TOOLS, None);
        let r = r.unwrap();
        assert_eq!(pieces, vec![Piece::Text("Checking.".into())]);
        assert_eq!(r.stop, Stop::ToolUse);
        assert_eq!(r.calls.len(), 2);
        assert_eq!(r.calls[0], ToolCall { id: "call_a".into(), name: "doc_read".into(), input: Ok(json!({"detail":"full"})) });
        assert_eq!(r.calls[1], ToolCall { id: "call_b".into(), name: "build_status".into(), input: Ok(json!({})) });
        assert_eq!(r.usage, Usage { input: 60, output: 40, cache_read: 64, cache_write: 0 });
        assert_eq!(r.items[0]["tool_calls"][0]["function"]["arguments"], "{\"detail\":\"full\"}");
        assert_eq!(r.items[0]["content"], "Checking.");
        for cut in (1..TOOLS.len()).step_by(5) {
            let (_, again) = run(TOOLS, Some(cut));
            assert_eq!(again.unwrap().calls, r.calls, "cut {cut}");
        }
    }

    #[test]
    fn a_server_that_sends_no_usage_says_so() {
        let s = "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"Hi\"},\"finish_reason\":\"stop\"}]}\n\ndata: [DONE]\n\n";
        assert!(!run(s, None).1.unwrap().usage_seen);
        assert!(run(TOOLS, None).1.unwrap().usage_seen);
    }

    #[test]
    fn openrouters_error_chunk_is_an_error() {
        let s = ": OPENROUTER PROCESSING\n\ndata: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"Hi\"}}]}\n\n\
data: {\"error\":{\"code\":502,\"message\":\"upstream died\"},\"choices\":[{\"index\":0,\"delta\":{},\"finish_reason\":\"error\"}]}\n\n";
        let (pieces, r) = run(s, None);
        assert_eq!(pieces, vec![Piece::Text("Hi".into())]);
        assert_eq!(r.unwrap_err(), WireError::new("providerError", "upstream died"));
    }

    #[test]
    fn length_and_content_filter_and_refusal() {
        let mk = |fr: &str| format!("data: {{\"choices\":[{{\"index\":0,\"delta\":{{}},\"finish_reason\":\"{fr}\"}}]}}\n\ndata: [DONE]\n\n");
        assert_eq!(run(&mk("length"), None).1.unwrap().stop, Stop::MaxTokens);
        assert_eq!(run(&mk("content_filter"), None).1.unwrap().stop, Stop::Refusal { category: Some("content_filter".into()), text: None });
        let s = "data: {\"choices\":[{\"index\":0,\"delta\":{\"refusal\":\"I can't\"}}]}\n\ndata: {\"choices\":[{\"index\":0,\"delta\":{},\"finish_reason\":\"stop\"}]}\n\n";
        assert_eq!(run(s, None).1.unwrap().stop, Stop::Refusal { category: None, text: Some("I can't".into()) });
    }

    #[test]
    fn a_stream_without_a_finish_is_incomplete() {
        let s = "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"Hi\"}}]}\n\n";
        assert_eq!(run(s, None).1.unwrap_err().code, "incomplete");
    }

    #[test]
    fn a_tool_call_without_an_id_gets_a_stable_one() {
        let s = "data: {\"choices\":[{\"index\":0,\"delta\":{\"tool_calls\":[{\"index\":0,\"function\":{\"name\":\"doc_read\",\"arguments\":\"{}\"}}]},\"finish_reason\":\"tool_calls\"}]}\n\n";
        let r = run(s, None).1.unwrap();
        assert_eq!(r.calls[0].id, "call_0");
        assert_eq!(r.items[0]["tool_calls"][0]["id"], "call_0");
    }

    fn ctx(official: bool) -> RequestCtx {
        RequestCtx {
            base_url: if official { "https://api.openai.com/v1".into() } else { "http://127.0.0.1:11434/v1".into() },
            model: "m".into(),
            effort: None,
            max_output_tokens: 1000,
            system: "SYS".into(),
            tools: vec![ToolSpec { name: "doc_read".into(), description: "d".into(), schema: json!({"type":"object"}) }],
            key: None,
            official,
            conversation_id: "c1".into(),
        }
    }

    #[test]
    fn openai_and_local_servers_get_the_fields_each_reads() {
        let r = OpenAiChat.request(&[], &ctx(true));
        assert_eq!(r.url, "https://api.openai.com/v1/chat/completions");
        assert_eq!(r.body["messages"][0]["role"], "developer");
        assert_eq!(r.body["max_completion_tokens"], 1000);
        assert!(r.body.get("max_tokens").is_none());
        assert_eq!(r.body["stream_options"]["include_usage"], true);
        let r = OpenAiChat.request(&[], &ctx(false));
        assert_eq!(r.body["messages"][0]["role"], "system");
        assert_eq!(r.body["max_tokens"], 1000, "Ollama ignores max_completion_tokens");
        assert!(r.body.get("max_completion_tokens").is_none());
        assert!(r.headers.iter().all(|(k, _)| k != "authorization"), "no key, no header");
    }
}
