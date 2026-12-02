//! The OpenAI Responses API (`POST {base}/responses`, streamed), STATELESS:
//! `store: false` always (OpenAI defaults to storing; OpenRouter refuses
//! `store: true`), and every output item (reasoning with its
//! `encrypted_content`, messages with their `phase`, function calls) is echoed
//! back verbatim in the next request's `input`. Shapes checked against
//! developers.openai.com on 2026-12-02.
//!
//! Every event carries `event:` and a `type` in its JSON; there is no `[DONE]`,
//! the stream ends after `response.completed` / `.incomplete` / `.failed`. The
//! `error` event is flat (`code`, `message` at the top level).

use std::collections::BTreeMap;

use serde_json::{json, Value};

use super::sse::SseEvent;
use super::wire::*;

pub struct OpenAiResponses;

impl Wire for OpenAiResponses {
    fn request(&self, history: &[Value], ctx: &RequestCtx) -> HttpRequest {
        let tools: Vec<Value> = ctx
            .tools
            .iter()
            // FLAT in this API, unlike Chat Completions
            .map(|t| json!({ "type": "function", "name": t.name, "description": t.description, "parameters": t.schema, "strict": false }))
            .collect();
        let mut body = json!({
            "model": ctx.model,
            "stream": true,
            "store": false,
            "instructions": ctx.system,
            "input": history,
            "tools": tools,
            "tool_choice": "auto",
            "max_output_tokens": ctx.max_output_tokens,
        });
        if let Some(e) = &ctx.effort {
            body["reasoning"] = json!({ "effort": e });
        }
        if ctx.official {
            body["prompt_cache_key"] = json!(ctx.conversation_id);
        }
        let mut headers = vec![("content-type".to_string(), "application/json".to_string())];
        if let Some(k) = &ctx.key {
            headers.push(("authorization".to_string(), format!("Bearer {k}")));
        }
        HttpRequest { url: join(&ctx.base_url, "responses"), headers, body }
    }

    fn parser(&self) -> Box<dyn StreamParser> {
        Box::new(Parser::default())
    }

    fn user_text(&self, text: &str) -> Vec<Value> {
        vec![json!({ "role": "user", "content": [{ "type": "input_text", "text": text }] })]
    }

    fn notices(&self, notes: &[String], _model: &str) -> Vec<Value> {
        if notes.is_empty() {
            return vec![];
        }
        vec![json!({ "role": "user", "content": [{ "type": "input_text", "text": format!("[SindriCAD note] {}", notes.join("\n")) }] })]
    }

    fn tool_results(&self, results: &[ToolOutcome]) -> Vec<Value> {
        results.iter().map(|r| json!({ "type": "function_call_output", "call_id": r.id, "output": r.content })).collect()
    }
}

#[derive(Default)]
struct Parser {
    /// output items by output_index, as `output_item.done` delivered them
    items: BTreeMap<u64, Value>,
    /// function-call arguments as they stream, by output_index
    args: BTreeMap<u64, String>,
    refusal: String,
    terminal: Option<Value>,
    kind: Option<String>,
    model: Option<String>,
}

impl StreamParser for Parser {
    fn usage_so_far(&self) -> Usage {
        // usage arrives only with the terminal event
        Usage::default()
    }

    fn feed(&mut self, ev: &SseEvent) -> Result<Vec<Piece>, WireError> {
        let v: Value = serde_json::from_str(&ev.data)
            .map_err(|e| WireError::new("badStream", format!("the provider sent an event that is not JSON ({e})")))?;
        let kind = v.get("type").and_then(Value::as_str).or(ev.event.as_deref()).unwrap_or("").to_string();
        let idx = v.get("output_index").and_then(Value::as_u64);
        let mut out = Vec::new();
        match kind.as_str() {
            "response.created" | "response.in_progress" => {
                if let Some(m) = v.pointer("/response/model").and_then(Value::as_str) {
                    self.model = Some(m.to_string());
                }
            }
            "response.output_item.added" => {
                if let (Some(i), Some(item)) = (idx, v.get("item")) {
                    self.items.entry(i).or_insert_with(|| item.clone());
                }
            }
            "response.output_text.delta" => {
                if let Some(d) = v.get("delta").and_then(Value::as_str) {
                    if !d.is_empty() {
                        out.push(Piece::Text(d.to_string()));
                    }
                }
            }
            "response.refusal.delta" => {
                if let Some(d) = v.get("delta").and_then(Value::as_str) {
                    self.refusal.push_str(d);
                }
            }
            "response.function_call_arguments.delta" => {
                if let (Some(i), Some(d)) = (idx, v.get("delta").and_then(Value::as_str)) {
                    self.args.entry(i).or_default().push_str(d);
                }
            }
            "response.function_call_arguments.done" => {
                if let (Some(i), Some(a)) = (idx, v.get("arguments").and_then(Value::as_str)) {
                    self.args.insert(i, a.to_string());
                }
            }
            "response.output_item.done" => {
                if let (Some(i), Some(item)) = (idx, v.get("item")) {
                    self.items.insert(i, item.clone());
                }
            }
            "response.completed" | "response.incomplete" => {
                self.terminal = v.get("response").cloned();
                self.kind = Some(kind);
            }
            "response.failed" => {
                let e = v.pointer("/response/error");
                let msg = e.and_then(|e| e.get("message")).and_then(Value::as_str).unwrap_or("the response failed");
                return Err(WireError::new("providerError", msg.chars().take(400).collect::<String>()));
            }
            "error" => {
                let msg = v.get("message").and_then(Value::as_str).unwrap_or("the provider reported an error mid-stream");
                let code = match v.get("code").and_then(Value::as_str) {
                    Some(c) if c.contains("rate_limit") => "rateLimited",
                    _ => "providerError",
                };
                return Err(WireError::new(code, msg.chars().take(400).collect::<String>()));
            }
            _ => {}
        }
        Ok(out)
    }

    fn finish(self: Box<Self>) -> Result<Reply, WireError> {
        let Some(resp) = self.terminal else {
            return Err(WireError::new("incomplete", "the reply stream ended before the reply did"));
        };
        // the terminal event's `output` is the whole list; the items gathered
        // on the way are the fallback when a server leaves it empty
        let mut items: Vec<Value> = resp.get("output").and_then(Value::as_array).cloned().unwrap_or_default();
        if items.is_empty() {
            items = self.items.values().cloned().collect();
        }
        let mut calls = Vec::new();
        let mut refused = !self.refusal.is_empty();
        for (k, it) in items.iter_mut().enumerate() {
            match it.get("type").and_then(Value::as_str) {
                Some("function_call") => {
                    // a server that sent the arguments only as deltas gets them filled in
                    let streamed = self.args.get(&(k as u64)).cloned();
                    let has = it.get("arguments").and_then(Value::as_str).map(|s| !s.is_empty()).unwrap_or(false);
                    if !has {
                        if let Some(a) = &streamed {
                            it["arguments"] = json!(a);
                        }
                    }
                    let raw = it.get("arguments").and_then(Value::as_str).unwrap_or("").to_string();
                    calls.push(ToolCall {
                        id: it.get("call_id").and_then(Value::as_str).unwrap_or("").to_string(),
                        name: it.get("name").and_then(Value::as_str).unwrap_or("").to_string(),
                        input: parse_args(&raw),
                    });
                }
                Some("message") => {
                    if let Some(parts) = it.get("content").and_then(Value::as_array) {
                        if parts.iter().any(|p| p.get("type").and_then(Value::as_str) == Some("refusal")) {
                            refused = true;
                        }
                    }
                }
                _ => {}
            }
        }
        let usage_seen = resp.get("usage").map(Value::is_object).unwrap_or(false);
        let n = |p: &str| resp.pointer(p).and_then(Value::as_u64).unwrap_or(0);
        let input = n("/usage/input_tokens");
        let cached = n("/usage/input_tokens_details/cached_tokens");
        let written = n("/usage/input_tokens_details/cache_write_tokens");
        let usage = Usage {
            input: input.saturating_sub(cached).saturating_sub(written),
            output: n("/usage/output_tokens"),
            cache_read: cached,
            cache_write: written,
        };
        let stop = if refused {
            Stop::Refusal { category: None, text: (!self.refusal.is_empty()).then(|| self.refusal.clone()) }
        } else if self.kind.as_deref() == Some("response.incomplete") {
            match resp.pointer("/incomplete_details/reason").and_then(Value::as_str) {
                Some("max_output_tokens") => Stop::MaxTokens,
                Some("content_filter") => Stop::Refusal { category: Some("content_filter".into()), text: None },
                Some(other) => Stop::Other(other.to_string()),
                None => Stop::Other("incomplete".into()),
            }
        } else if calls.is_empty() {
            Stop::EndTurn
        } else {
            Stop::ToolUse
        };
        let model = resp.get("model").and_then(Value::as_str).map(str::to_string).or(self.model);
        Ok(Reply { items, calls, stop, usage, usage_seen, model })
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

    const STREAM: &str = include_str!("fixtures/openai_responses_tool_call.sse");

    #[test]
    fn reasoning_text_and_a_function_call_echo_verbatim() {
        let (pieces, r) = run(STREAM, None);
        let r = r.unwrap();
        assert_eq!(pieces, vec![Piece::Text("Look".into()), Piece::Text("ing.".into())]);
        assert_eq!(r.stop, Stop::ToolUse);
        assert_eq!(r.calls, vec![ToolCall { id: "call_1".into(), name: "doc_read".into(), input: Ok(json!({"detail":"full"})) }]);
        assert_eq!(r.items.len(), 3);
        assert_eq!(r.items[0]["encrypted_content"], "gAAA");
        assert_eq!(r.items[1]["phase"], "commentary");
        assert_eq!(r.usage, Usage { input: 100, output: 30, cache_read: 900, cache_write: 0 });
        for cut in (1..STREAM.len()).step_by(11) {
            let (_, again) = run(STREAM, Some(cut));
            assert_eq!(again.unwrap().items, r.items, "cut {cut}");
        }
    }

    #[test]
    fn max_output_tokens_is_incomplete_not_done() {
        let s = "event: response.incomplete\ndata: {\"type\":\"response.incomplete\",\"response\":{\"status\":\"incomplete\",\"incomplete_details\":{\"reason\":\"max_output_tokens\"},\"output\":[],\"usage\":{\"input_tokens\":1,\"output_tokens\":2}},\"sequence_number\":3}\n\n";
        assert_eq!(run(s, None).1.unwrap().stop, Stop::MaxTokens);
    }

    #[test]
    fn the_flat_error_event_and_a_failed_response() {
        let s = "event: error\ndata: {\"type\":\"error\",\"code\":\"rate_limit_exceeded\",\"message\":\"slow down\",\"param\":null,\"sequence_number\":1}\n\n";
        assert_eq!(run(s, None).1.unwrap_err(), WireError::new("rateLimited", "slow down"));
        let s = "event: response.failed\ndata: {\"type\":\"response.failed\",\"response\":{\"status\":\"failed\",\"error\":{\"code\":\"server_error\",\"message\":\"boom\"}}}\n\n";
        assert_eq!(run(s, None).1.unwrap_err().message, "boom");
    }

    #[test]
    fn a_refusal_part_is_a_refusal() {
        let s = "event: response.refusal.delta\ndata: {\"type\":\"response.refusal.delta\",\"output_index\":0,\"delta\":\"no\"}\n\n\
event: response.completed\ndata: {\"type\":\"response.completed\",\"response\":{\"output\":[{\"type\":\"message\",\"role\":\"assistant\",\"content\":[{\"type\":\"refusal\",\"refusal\":\"no\"}]}],\"usage\":{}}}\n\n";
        assert_eq!(run(s, None).1.unwrap().stop, Stop::Refusal { category: None, text: Some("no".into()) });
    }

    #[test]
    fn stateless_request_shape() {
        let ctx = RequestCtx {
            base_url: "https://api.openai.com/v1".into(),
            model: "gpt-6.1-sol".into(),
            effort: Some("low".into()),
            max_output_tokens: 32000,
            system: "SYS".into(),
            tools: vec![ToolSpec { name: "doc_read".into(), description: "d".into(), schema: json!({"type":"object"}) }],
            key: Some("k-test".into()),
            official: true,
            conversation_id: "c1".into(),
        };
        let r = OpenAiResponses.request(&[], &ctx);
        assert_eq!(r.url, "https://api.openai.com/v1/responses");
        assert_eq!(r.body["store"], false);
        assert_eq!(r.body["instructions"], "SYS");
        assert_eq!(r.body["tools"][0]["name"], "doc_read", "function tools are flat here");
        assert_eq!(r.body["reasoning"]["effort"], "low");
        assert_eq!(r.body["max_output_tokens"], 32000);
        assert!(r.headers.iter().any(|(k, v)| k == "authorization" && v == "Bearer k-test"));
        assert!(!r.body.to_string().contains("k-test"));
        let out = OpenAiResponses.tool_results(&[ToolOutcome { id: "call_1".into(), content: "{}".into(), is_error: false }]);
        assert_eq!(out[0], json!({"type":"function_call_output","call_id":"call_1","output":"{}"}));
    }
}
