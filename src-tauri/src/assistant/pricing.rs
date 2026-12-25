//! What a request costs, as an ESTIMATE: list prices per million tokens on the
//! date below, for the provider's own API only. The panel always labels the
//! figure an estimate with this date, because prices change and the bill is
//! the provider's, not ours.
//!
//! A model not in this table has no price: the panel shows tokens and says the
//! spend cap cannot apply to it. A local server (Ollama, LM Studio, llama.cpp
//! on this machine or the LAN) costs nothing.
//!
//! Sources: Anthropic, the claude-api reference's model table (cached
//! 2026-11-03; Opus 5.6 and Sonnet 5.6 from the pricing page on 2026-12-22),
//! cache reads as listed there, cache writes at 1.25x input
//! (5-minute TTL). OpenAI, developers.openai.com/api/docs/pricing read on
//! 2026-12-02 (Standard tier, up to 272K context), cache writes as the 30-minute
//! rate where one is listed.

use serde::Serialize;

use super::wire::Usage;

pub const ANTHROPIC_DATE: &str = "2026-11-03";
/// The 5.6 models, released after the table above was read.
const ANTHROPIC_5_6_DATE: &str = "2026-12-22";
pub const OPENAI_DATE: &str = "2026-12-02";

#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Price {
    pub input: f64,
    pub output: f64,
    pub cache_read: f64,
    pub cache_write: f64,
    /// Above this many prompt tokens a request bills at `long` instead.
    #[serde(skip)]
    pub long_above: Option<(u64, f64, f64)>,
    #[serde(skip)]
    pub date: &'static str,
}

const fn p(input: f64, output: f64, cache_read: f64, cache_write: f64, date: &'static str) -> Price {
    Price { input, output, cache_read, cache_write, long_above: None, date }
}

const fn a(input: f64, output: f64, cache_read: f64) -> Price {
    p(input, output, cache_read, input * 1.25, ANTHROPIC_DATE)
}

const fn o(input: f64, cached: f64, output: f64) -> Price {
    p(input, output, cached, input * 1.25, OPENAI_DATE)
}

const ANTHROPIC: &[(&str, Price)] = &[
    ("claude-fable-5-2", a(8.0, 40.0, 0.20)),
    ("claude-fable-5-1", a(10.0, 50.0, 0.25)),
    ("claude-fable-5", a(10.0, 50.0, 1.00)),
    ("claude-opus-5-6", p(4.0, 20.0, 0.20, 5.0, ANTHROPIC_5_6_DATE)),
    ("claude-opus-5-5", a(4.0, 20.0, 0.20)),
    ("claude-opus-5", a(5.0, 25.0, 0.50)),
    ("claude-opus-4-8", a(5.0, 25.0, 0.50)),
    ("claude-opus-4-7", a(5.0, 25.0, 0.50)),
    ("claude-opus-4-6", a(5.0, 25.0, 0.50)),
    ("claude-sonnet-5-6", p(2.0, 10.0, 0.10, 2.50, ANTHROPIC_5_6_DATE)),
    ("claude-sonnet-5-5", a(2.0, 10.0, 0.10)),
    ("claude-sonnet-5", a(2.0, 10.0, 0.20)),
    ("claude-sonnet-4-6", a(3.0, 15.0, 0.30)),
    // $0.10 / $0.50 up to 100K prompt tokens, $0.50 / $2.50 beyond
    ("claude-haiku-5-5", Price { long_above: Some((100_000, 0.50, 2.50)), ..a(0.10, 0.50, 0.01) }),
    ("claude-haiku-4-5", a(1.0, 5.0, 0.10)),
];

const OPENAI: &[(&str, Price)] = &[
    ("gpt-6.2-astra", o(8.0, 0.40, 40.0)),
    ("gpt-6.2-sol", o(2.0, 0.10, 10.0)),
    ("gpt-6-astra", o(10.0, 1.0, 50.0)),
    ("gpt-6.1-sol", o(2.0, 0.10, 10.0)),
    ("gpt-6.1-terra", o(1.0, 0.05, 5.0)),
    ("gpt-6-sol", o(2.0, 0.20, 10.0)),
    ("gpt-6-luna", o(0.10, 0.01, 0.50)),
    ("gpt-5.6-sol", o(5.0, 0.50, 30.0)),
    ("gpt-5.6-terra", o(2.0, 0.20, 12.0)),
    ("gpt-5.6-luna", o(0.20, 0.02, 1.20)),
    ("gpt-5.5", o(5.0, 0.50, 30.0)),
    ("gpt-5.4", o(2.50, 0.25, 15.0)),
    ("gpt-5.4-mini", o(0.75, 0.075, 4.50)),
    ("gpt-5.4-nano", o(0.20, 0.02, 1.25)),
    ("gpt-5.2", o(1.75, 0.175, 14.0)),
    ("gpt-5", o(1.25, 0.125, 10.0)),
    ("gpt-5-mini", o(0.25, 0.025, 2.0)),
    ("gpt-5-nano", o(0.05, 0.005, 0.40)),
];

/// What the panel shows next to the model and the spend so far.
#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
#[serde(rename_all = "camelCase", tag = "kind")]
pub enum Pricing {
    /// Listed prices, an estimate as of `date`.
    Listed { price: Price, date: &'static str },
    /// A server on this machine or the LAN.
    Local,
    /// Not in the table: tokens only, and no spend cap.
    Unknown,
}

/// `model` exactly, or with a dated snapshot suffix (`gpt-5-2026-08-07`).
fn lookup(table: &[(&str, Price)], model: &str) -> Option<Price> {
    table.iter().find_map(|(id, price)| {
        let rest = model.strip_prefix(id)?;
        let dated = rest.strip_prefix('-').map(|d| d.len() == 10 && d.as_bytes()[4] == b'-' && d.as_bytes()[7] == b'-' && d.replace('-', "").chars().all(|c| c.is_ascii_digit()));
        (rest.is_empty() || dated == Some(true)).then_some(*price)
    })
}

/// `format` is the wire format; `official` whether the base URL is the
/// provider's own API; `local` whether it is on this machine or the LAN.
pub fn pricing(format: &str, official: bool, local: bool, model: &str) -> Pricing {
    if local {
        return Pricing::Local;
    }
    if !official {
        return Pricing::Unknown;
    }
    let table = if format == "anthropic" { ANTHROPIC } else { OPENAI };
    match lookup(table, model) {
        Some(price) => Pricing::Listed { price, date: price.date },
        None => Pricing::Unknown,
    }
}

impl Pricing {
    /// USD for one request, or None when unknown.
    pub fn cost(&self, u: &Usage) -> Option<f64> {
        match self {
            Pricing::Local => Some(0.0),
            Pricing::Unknown => None,
            Pricing::Listed { price, .. } => {
                let prompt = u.input + u.cache_read + u.cache_write;
                let (input, output) = match price.long_above {
                    Some((limit, i, o)) if prompt > limit => (i, o),
                    _ => (price.input, price.output),
                };
                Some(
                    (u.input as f64 * input
                        + u.output as f64 * output
                        + u.cache_read as f64 * price.cache_read
                        + u.cache_write as f64 * price.cache_write)
                        / 1_000_000.0,
                )
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn exact_ids_and_dated_snapshots_only() {
        assert!(matches!(pricing("anthropic", true, false, "claude-opus-5-5"), Pricing::Listed { .. }));
        assert!(matches!(pricing("openaiChat", true, false, "gpt-5-2026-08-07"), Pricing::Listed { .. }));
        // "gpt-5" must not price "gpt-5.5-pro" or a made-up suffix
        assert_eq!(pricing("openaiChat", true, false, "gpt-5.5-pro"), Pricing::Unknown);
        assert_eq!(pricing("openaiChat", true, false, "gpt-5-turbo"), Pricing::Unknown);
        assert_eq!(pricing("anthropic", true, false, "claude-opus-5-5-fast"), Pricing::Unknown);
    }

    #[test]
    fn a_proxy_is_unknown_and_a_local_server_is_free() {
        assert_eq!(pricing("openaiChat", false, false, "gpt-5"), Pricing::Unknown);
        assert_eq!(pricing("openaiChat", false, true, "llama3"), Pricing::Local);
        assert_eq!(Pricing::Local.cost(&Usage { input: 5, output: 5, ..Default::default() }), Some(0.0));
    }

    #[test]
    fn opus_5_5_cost_with_cache() {
        let pr = pricing("anthropic", true, false, "claude-opus-5-5");
        // 1M uncached in ($4) + 1M out ($20) + 1M cache read ($0.20) + 1M cache write ($5)
        let c = pr.cost(&Usage { input: 1_000_000, output: 1_000_000, cache_read: 1_000_000, cache_write: 1_000_000 }).unwrap();
        assert!((c - 29.2).abs() < 1e-9, "{c}");
    }

    #[test]
    fn the_5_6_models_are_priced_so_the_spend_cap_applies() {
        let u = Usage { input: 1_000_000, output: 1_000_000, cache_read: 1_000_000, cache_write: 1_000_000 };
        for (m, want) in [("claude-opus-5-6", 29.2), ("claude-sonnet-5-6", 14.6)] {
            let c = pricing("anthropic", true, false, m).cost(&u).unwrap();
            assert!((c - want).abs() < 1e-9, "{m} {c}");
        }
    }

    #[test]
    fn haiku_5_5_bills_long_prompts_at_the_higher_rate() {
        let pr = pricing("anthropic", true, false, "claude-haiku-5-5");
        let short = pr.cost(&Usage { input: 100_000, output: 0, ..Default::default() }).unwrap();
        let long = pr.cost(&Usage { input: 100_001, output: 0, ..Default::default() }).unwrap();
        assert!((short - 0.01).abs() < 1e-9);
        assert!((long - 100_001.0 * 0.5 / 1e6).abs() < 1e-9);
    }
}
