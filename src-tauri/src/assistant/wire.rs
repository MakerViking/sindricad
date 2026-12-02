//! What the three wire formats have in common, so the loop (turn.rs) is
//! written once.
//!
//! History is kept in each format's OWN shape (a `Vec<Value>` of its messages
//! or input items) and only ever appended to. That is what Anthropic's preserved
//! thinking requires (thinking blocks passed back unchanged, earlier turns never
//! edited), what the Responses API's reasoning items need (echoed verbatim), and
//! what keeps a prompt cache valid on every provider. A conversation is
//! therefore tied to one format and one model; changing either starts a new one.

use serde_json::Value;

use super::sse::SseEvent;

/// A tool the model may call, as the app's schema (`agent.tools`) describes it.
/// The name is the MCP spelling (`doc_apply`).
#[derive(Debug, Clone, PartialEq)]
pub struct ToolSpec {
    pub name: String,
    pub description: String,
    pub schema: Value,
}

/// Everything one request needs besides the history. `Debug` is written by
/// hand below so a `{:?}` can never print the key.
#[derive(Clone)]
pub struct RequestCtx {
    pub base_url: String,
    pub model: String,
    /// None: the provider's own default (not sent).
    pub effort: Option<String>,
    pub max_output_tokens: u32,
    pub system: String,
    pub tools: Vec<ToolSpec>,
    /// Sent as a header, never logged. None for a local server that takes none.
    pub key: Option<String>,
    /// The provider's own host (api.anthropic.com, api.openai.com): features
    /// only the real API has are sent only there.
    pub official: bool,
    /// Stable per conversation: OpenAI's `prompt_cache_key`.
    pub conversation_id: String,
}

impl std::fmt::Debug for RequestCtx {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("RequestCtx")
            .field("base_url", &self.base_url)
            .field("model", &self.model)
            .field("effort", &self.effort)
            .field("max_output_tokens", &self.max_output_tokens)
            .field("tools", &self.tools.len())
            .field("key", &self.key.as_ref().map(|_| "[set]"))
            .field("official", &self.official)
            .finish()
    }
}

pub struct HttpRequest {
    pub url: String,
    /// Header values may hold the key: never print this struct.
    pub headers: Vec<(String, String)>,
    pub body: Value,
}

#[derive(Debug, Clone, Copy, Default, PartialEq)]
pub struct Usage {
    /// Input tokens billed at the full rate (cache reads and writes excluded).
    pub input: u64,
    pub output: u64,
    pub cache_read: u64,
    pub cache_write: u64,
}

#[derive(Debug, Clone, PartialEq)]
pub enum Stop {
    EndTurn,
    ToolUse,
    MaxTokens,
    /// The provider declined. `category` is Anthropic's `stop_details.category`
    /// or OpenAI's content filter; the text is what the model said, if anything.
    Refusal { category: Option<String>, text: Option<String> },
    /// Anthropic: resume by sending the history as it is.
    PauseTurn,
    Other(String),
}

/// A complete tool call. `input` is Err(raw text) when the arguments were not
/// a JSON object: answered as an INVALID_JSON error, never run.
#[derive(Debug, Clone, PartialEq)]
pub struct ToolCall {
    pub id: String,
    pub name: String,
    pub input: Result<Value, String>,
}

/// What a parser hands up while the stream runs.
#[derive(Debug, Clone, PartialEq)]
pub enum Piece {
    Text(String),
}

/// One finished response.
#[derive(Debug, Clone)]
pub struct Reply {
    /// The history items to append, in the format's own shape.
    pub items: Vec<Value>,
    pub calls: Vec<ToolCall>,
    pub stop: Stop,
    pub usage: Usage,
    /// Whether the provider reported usage at all. A Chat Completions server
    /// that ignores `include_usage` reports none, and a reply priced from
    /// zeros would make the spend cap read low.
    pub usage_seen: bool,
    /// The model the provider says served it (a server-side fallback may differ).
    pub model: Option<String>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct WireError {
    pub code: String,
    pub message: String,
}

impl WireError {
    pub fn new(code: &str, message: impl Into<String>) -> Self {
        WireError { code: code.to_string(), message: message.into() }
    }
}

pub trait StreamParser: Send {
    fn feed(&mut self, ev: &SseEvent) -> Result<Vec<Piece>, WireError>;
    /// What the provider has reported so far, for a reply that never finished
    /// (Stop, a dropped connection, an error mid-stream): the provider still
    /// bills it.
    fn usage_so_far(&self) -> Usage;
    /// The stream closed. An incomplete reply (no terminal event) is an error:
    /// it is never appended, so the history stays valid.
    fn finish(self: Box<Self>) -> Result<Reply, WireError>;
}

/// A tool call's outcome, as the loop hands it to the format.
#[derive(Debug, Clone)]
pub struct ToolOutcome {
    pub id: String,
    pub content: String,
    pub is_error: bool,
}

pub trait Wire: Send + Sync {
    fn request(&self, history: &[Value], ctx: &RequestCtx) -> HttpRequest;
    fn parser(&self) -> Box<dyn StreamParser>;
    fn user_text(&self, text: &str) -> Vec<Value>;
    /// App notices for the model (document changed, the user stopped you). On
    /// Anthropic, a mid-conversation system message where the model takes one;
    /// elsewhere a short user-role note. Placed right before the request.
    fn notices(&self, notes: &[String], model: &str) -> Vec<Value>;
    /// All results of one reply's tool calls, in call order.
    fn tool_results(&self, results: &[ToolOutcome]) -> Vec<Value>;
}

/// The text of an HTTP error body, made safe to show: the provider's own
/// message when it is JSON (`error.message`), capped, never the whole body.
pub fn error_message(status: u16, body: &str) -> String {
    let parsed: Option<Value> = serde_json::from_str(body).ok();
    let msg = parsed
        .as_ref()
        .and_then(|v| {
            v.pointer("/error/message")
                .or_else(|| v.get("message"))
                .or_else(|| v.get("error").filter(|e| e.is_string()))
                .and_then(Value::as_str)
                .map(str::to_string)
        })
        .unwrap_or_else(|| body.chars().take(200).collect());
    let msg: String = msg.chars().filter(|c| !c.is_control() || *c == ' ').take(400).collect();
    format!("HTTP {status}: {}", msg.trim())
}

/// The code an HTTP status means to the panel.
pub fn status_code(status: u16) -> &'static str {
    match status {
        401 | 403 => "keyRefused",
        404 => "notFound",
        408 | 504 => "timedOut",
        413 => "tooLarge",
        429 => "rateLimited",
        529 | 503 => "overloaded",
        400..=499 => "badRequest",
        _ => "providerError",
    }
}

/// Parse a tool call's argument text: an object, or the raw text as an error.
/// Empty arguments mean "no arguments" (a tool with an empty schema).
pub fn parse_args(raw: &str) -> Result<Value, String> {
    if raw.trim().is_empty() {
        return Ok(Value::Object(Default::default()));
    }
    match serde_json::from_str::<Value>(raw) {
        Ok(v @ Value::Object(_)) => Ok(v),
        _ => Err(raw.to_string()),
    }
}

/// The base URL joined with a path, without doubling or losing a slash.
pub fn join(base: &str, path: &str) -> String {
    format!("{}/{}", base.trim_end_matches('/'), path.trim_start_matches('/'))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_error_body_shows_the_providers_message_only() {
        let b = r#"{"type":"error","error":{"type":"authentication_error","message":"invalid x-api-key"}}"#;
        assert_eq!(error_message(401, b), "HTTP 401: invalid x-api-key");
        assert_eq!(error_message(500, "<html>\nboom</html>"), "HTTP 500: <html>boom</html>");
        assert_eq!(error_message(404, r#"{"error":"model not found"}"#), "HTTP 404: model not found");
    }

    #[test]
    fn arguments_are_an_object_or_an_error() {
        assert_eq!(parse_args(""), Ok(serde_json::json!({})));
        assert_eq!(parse_args("{\"a\":1}"), Ok(serde_json::json!({"a":1})));
        assert_eq!(parse_args("{\"a\":"), Err("{\"a\":".to_string()));
        assert_eq!(parse_args("[1]"), Err("[1]".to_string()));
    }

    #[test]
    fn the_debug_form_of_a_request_never_shows_the_key() {
        let c = RequestCtx {
            base_url: "https://api.anthropic.com".into(),
            model: "m".into(),
            effort: None,
            max_output_tokens: 1,
            system: "s".into(),
            tools: vec![],
            key: Some("sk-ant-secret-123".into()),
            official: true,
            conversation_id: "c".into(),
        };
        let d = format!("{c:?}");
        assert!(!d.contains("sk-ant"), "{d}");
        assert!(d.contains("[set]"));
    }

    #[test]
    fn joining_a_base_url() {
        assert_eq!(join("https://x/v1/", "/chat/completions"), "https://x/v1/chat/completions");
        assert_eq!(join("https://x/v1", "responses"), "https://x/v1/responses");
    }
}
