//! Server-sent events, decoded incrementally from whatever chunks the network
//! hands over. All three wire formats stream this way: Anthropic names every
//! event (`event:` + `data:`), the Responses API names them too, and Chat
//! Completions sends bare `data:` lines ending in `data: [DONE]`.
//!
//! A chunk boundary can fall anywhere: inside a line, between `\r` and `\n`,
//! inside a multi-byte character. So bytes are buffered until a whole line is
//! there, and only whole lines are decoded as UTF-8.
//!
//! Lines starting with `:` are comments (OpenRouter's `: OPENROUTER
//! PROCESSING` keep-alive, llama.cpp's pings) and are skipped.

/// One event: its `event:` name when the server gave one, and its `data:`
/// lines joined with `\n` as the spec says.
#[derive(Debug, Clone, PartialEq)]
pub struct SseEvent {
    pub event: Option<String>,
    pub data: String,
}

/// A line this long is not a stream from a model API. Refusing it bounds the
/// buffer: a server that never sends a newline cannot grow it without limit.
pub const MAX_LINE: usize = 8 * 1024 * 1024;
/// The same bound for one EVENT: many `data:` lines without the blank line
/// that ends them would otherwise pile up without limit.
pub const MAX_EVENT: usize = 8 * 1024 * 1024;

#[derive(Debug, Default)]
pub struct SseDecoder {
    buf: Vec<u8>,
    event: Option<String>,
    data: Vec<String>,
    data_bytes: usize,
}

impl SseDecoder {
    pub fn new() -> Self {
        Self::default()
    }

    /// Feed one chunk; get back every event it completed.
    pub fn push(&mut self, chunk: &[u8]) -> Result<Vec<SseEvent>, String> {
        self.buf.extend_from_slice(chunk);
        let mut out = Vec::new();
        loop {
            let Some(nl) = self.buf.iter().position(|&b| b == b'\n' || b == b'\r') else {
                if self.buf.len() > MAX_LINE {
                    return Err(format!("a stream line passed {MAX_LINE} bytes"));
                }
                return Ok(out);
            };
            // "\r\n" is one line ending. A "\r" that ends the buffer may be the
            // first half of one: wait for the next chunk to say.
            let mut end = nl + 1;
            if self.buf[nl] == b'\r' {
                match self.buf.get(nl + 1) {
                    Some(b'\n') => end = nl + 2,
                    Some(_) => {}
                    None => return Ok(out),
                }
            }
            let line: Vec<u8> = self.buf.drain(..end).take(nl).collect();
            let line = String::from_utf8_lossy(&line);
            if let Some(ev) = self.line(&line)? {
                out.push(ev);
            }
        }
    }

    /// The stream ended: an event the server did not close with a blank line
    /// still counts (some servers end on `data: [DONE]` with no blank line).
    pub fn finish(&mut self) -> Vec<SseEvent> {
        let mut out = Vec::new();
        if !self.buf.is_empty() {
            let rest = std::mem::take(&mut self.buf);
            let line = String::from_utf8_lossy(&rest).into_owned();
            let line = line.trim_end_matches(['\r', '\n']);
            if let Ok(Some(ev)) = self.line(line) {
                out.push(ev);
            }
        }
        if let Some(ev) = self.dispatch() {
            out.push(ev);
        }
        out
    }

    fn line(&mut self, line: &str) -> Result<Option<SseEvent>, String> {
        if line.is_empty() {
            return Ok(self.dispatch());
        }
        if line.starts_with(':') {
            return Ok(None);
        }
        let (field, value) = match line.split_once(':') {
            Some((f, v)) => (f, v.strip_prefix(' ').unwrap_or(v)),
            None => (line, ""),
        };
        match field {
            "event" => self.event = Some(value.to_string()),
            "data" => {
                self.data_bytes += value.len() + 1;
                if self.data_bytes > MAX_EVENT {
                    return Err(format!("a stream event passed {MAX_EVENT} bytes"));
                }
                self.data.push(value.to_string());
            }
            // id and retry are for reconnecting, which a model stream never does
            _ => {}
        }
        Ok(None)
    }

    fn dispatch(&mut self) -> Option<SseEvent> {
        let event = self.event.take();
        if self.data.is_empty() {
            // an `event:` with no data is nothing to act on
            return None;
        }
        self.data_bytes = 0;
        let data = std::mem::take(&mut self.data).join("\n");
        Some(SseEvent { event, data })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn all(chunks: &[&[u8]]) -> Vec<SseEvent> {
        let mut d = SseDecoder::new();
        let mut out = Vec::new();
        for c in chunks {
            out.extend(d.push(c).unwrap());
        }
        out.extend(d.finish());
        out
    }

    #[test]
    fn named_events_and_bare_data_lines() {
        let evs = all(&[b"event: message_start\ndata: {\"a\":1}\n\ndata: {\"b\":2}\n\n"]);
        assert_eq!(evs.len(), 2);
        assert_eq!(evs[0].event.as_deref(), Some("message_start"));
        assert_eq!(evs[0].data, "{\"a\":1}");
        assert_eq!(evs[1].event, None);
        assert_eq!(evs[1].data, "{\"b\":2}");
    }

    #[test]
    fn a_chunk_boundary_anywhere_changes_nothing() {
        let whole = "event: x\r\ndata: {\"t\":\"h\u{e9}llo \u{1F600}\"}\r\n\r\n: comment\r\ndata: [DONE]\r\n\r\n".as_bytes();
        let expect = all(&[whole]);
        assert_eq!(expect.len(), 2);
        // every split point, including inside the multi-byte characters and
        // between \r and \n
        for i in 0..whole.len() {
            assert_eq!(all(&[&whole[..i], &whole[i..]]), expect, "split at {i}");
        }
        // one byte at a time
        let bytes: Vec<&[u8]> = whole.chunks(1).collect();
        assert_eq!(all(&bytes), expect);
    }

    #[test]
    fn comments_and_keepalives_are_skipped() {
        let evs = all(&[b": OPENROUTER PROCESSING\n\n: ping\n\ndata: {}\n\n"]);
        assert_eq!(evs, vec![SseEvent { event: None, data: "{}".into() }]);
    }

    #[test]
    fn multi_line_data_is_joined_with_newlines() {
        let evs = all(&[b"data: a\ndata: b\n\n"]);
        assert_eq!(evs[0].data, "a\nb");
    }

    #[test]
    fn an_unterminated_last_event_still_arrives() {
        let evs = all(&[b"data: [DONE]"]);
        assert_eq!(evs[0].data, "[DONE]");
    }

    #[test]
    fn data_lines_that_never_end_an_event_are_refused_past_the_cap() {
        let mut d = SseDecoder::new();
        let line = format!("data: {}\n", "a".repeat(1024 * 1024));
        let mut refused = false;
        for _ in 0..9 {
            if d.push(line.as_bytes()).is_err() {
                refused = true;
                break;
            }
        }
        assert!(refused);
    }

    #[test]
    fn a_line_without_end_is_refused_past_the_cap() {
        let mut d = SseDecoder::new();
        let big = vec![b'a'; MAX_LINE + 1];
        assert!(d.push(&big).is_err());
    }
}
