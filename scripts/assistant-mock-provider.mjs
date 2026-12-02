#!/usr/bin/env node
// A MOCK model provider for the in-app assistant (Labs), so its whole path can
// be driven without an API key: the panel, the Rust loop, the HTTP and SSE, the
// tool calls through the action layer, approvals, Stop, the caps and the cost
// line. It speaks all three wire formats the assistant does:
//
//   POST /v1/messages          Anthropic Messages (SSE)
//   POST /v1/chat/completions  OpenAI Chat Completions (SSE)
//   POST /v1/responses         OpenAI Responses API (SSE)
//
// It is not a model. It reads the latest user message and follows a script:
//
//   "read" (or anything else)  doc_read, then a sentence about what came back
//   "box L W H"                adds a box (doc_apply feature.add), then reports
//   "set NAME to EXPR"         param.set (asks you when NAME is your parameter)
//   "save"                     doc_save (always asks you)
//   "slow"                     streams a long reply slowly (press Stop mid-way)
//   "refuse"                   the provider declines (refusal / content filter)
//   "loop"                     calls build_status until a cap stops it
//
// Usage:
//   node scripts/assistant-mock-provider.mjs [--port 8799] [--dump DIR]
// then in the app: Settings > Labs > AI assistant on, View > Assistant, set up
// a provider with address http://127.0.0.1:8799 (Anthropic, or Other with
// http://127.0.0.1:8799/v1 for the OpenAI formats) and any model id. A local
// address needs no key and is "on your network".
//
// It logs one line per request to stderr: the format, the message roles, the
// tool count and whether the cache breakpoints are where they should be. It
// NEVER prints a header value (an Authorization or x-api-key header may hold a
// real key if someone points a real key at it). --dump writes each request
// BODY (bodies carry no key) to DIR/req-NNN.json for diffing prefixes.
//
// Never binds 5173 or 8765 (the app's own ports in a normal run).

import http from "node:http";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const args = process.argv.slice(2);
const opt = (name, dflt) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : dflt;
};
const PORT = Number(opt("--port", "8799"));
const DUMP = opt("--dump", null);
if ([5173, 8765].includes(PORT)) {
  console.error("refusing a port the app itself uses");
  process.exit(2);
}
if (DUMP) mkdirSync(DUMP, { recursive: true });
let seq = 0;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// --- reading the conversation, whatever the format --------------------------------

/** The items of a request in one neutral shape: {role, text, toolResult}. */
function items(format, body) {
  const out = [];
  if (format === "responses") {
    for (const it of body.input ?? []) {
      if (it.type === "function_call_output") out.push({ role: "tool", text: String(it.output ?? "") });
      else if (it.role === "user") {
        const text = typeof it.content === "string" ? it.content : (it.content ?? []).map((p) => p.text ?? "").join("");
        out.push({ role: text.startsWith("[SindriCAD note]") ? "note" : "user", text });
      } else out.push({ role: "assistant", text: "" });
    }
    return out;
  }
  for (const m of body.messages ?? []) {
    if (m.role === "tool") out.push({ role: "tool", text: String(m.content ?? "") });
    else if (m.role === "system" || m.role === "developer") out.push({ role: "note", text: String(m.content ?? "") });
    else if (m.role === "user" && Array.isArray(m.content)) {
      const results = m.content.filter((b) => b.type === "tool_result");
      for (const r of results) out.push({ role: "tool", text: typeof r.content === "string" ? r.content : JSON.stringify(r.content) });
      const text = m.content.filter((b) => b.type === "text").map((b) => b.text).join("");
      if (text) out.push({ role: text.startsWith("[SindriCAD note]") ? "note" : "user", text });
    } else if (m.role === "user") {
      const text = String(m.content ?? "");
      out.push({ role: text.startsWith("[SindriCAD note]") ? "note" : "user", text });
    } else out.push({ role: m.role, text: "" });
  }
  return out;
}

/** What to do next: {text} or {tool: {name, input}}, plus a stop kind. */
function decide(list) {
  let lastUser = -1;
  list.forEach((x, i) => {
    if (x.role === "user") lastUser = i;
  });
  const said = lastUser >= 0 ? list[lastUser].text.trim() : "";
  const results = list.slice(lastUser + 1).filter((x) => x.role === "tool");
  const k = results.length;
  const last = results[k - 1]?.text ?? "";
  const brief = (s) => (s.length > 300 ? s.slice(0, 300) + "…" : s);
  const notes = list.filter((x) => x.role === "note" && !x.text.startsWith("You are")).map((x) => x.text);
  const heard = notes.length ? ` (I was told: ${notes[notes.length - 1].replace(/^\[SindriCAD note\] /, "")})` : "";

  let m;
  if (/^refuse\b/i.test(said)) return { refuse: true };
  if (/^slow\b/i.test(said)) return { text: "I am writing a long and slow reply so you can press Stop in the middle of it. ".repeat(12), slowMs: 400 };
  if (/^loop\b/i.test(said)) return { tool: { name: "build_status", input: {} } };
  if (/^save\b/i.test(said)) {
    return k === 0 ? { tool: { name: "doc_save", input: {} } } : { text: `The save answered: ${brief(last)}` };
  }
  if ((m = /^box\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)/i.exec(said))) {
    if (k === 0) {
      const [, l, w, h] = m;
      return { tool: { name: "doc_apply", input: { label: `add a ${l} x ${w} x ${h} box`, ops: [{ op: "feature.add", feature: { type: "box", length: Number(l), width: Number(w), height: Number(h) } }] } } };
    }
    return { text: `Added the box. The app answered: ${brief(last)}` };
  }
  if ((m = /^set\s+(\w+)\s+to\s+(.+)$/i.exec(said))) {
    if (k === 0) return { tool: { name: "doc_apply", input: { label: `set ${m[1]}`, ops: [{ op: "param.set", name: m[1], expr: m[2].trim() }] } } };
    return { text: `Parameter ${m[1]}: ${brief(last)}` };
  }
  if (k === 0) return { tool: { name: "doc_read", input: { detail: "full" } } };
  let summary = brief(last);
  try {
    const r = JSON.parse(last);
    if (r.ok) summary = `${r.result.features?.length ?? 0} features, parameters: ${(r.result.parameters ?? []).map((p) => p.name ?? p).join(", ") || "none"}`;
  } catch {
    // capped results are not JSON; show the start
  }
  return { text: `I read the document: **${summary}**.${heard}` };
}

// --- writing a reply in each format -------------------------------------------------

function sseEvent(res, event, data) {
  if (event) res.write(`event: ${event}\n`);
  res.write(`data: ${JSON.stringify(data)}\n\n`);
}

function pieces(text) {
  const out = [];
  for (let i = 0; i < text.length; i += 16) out.push(text.slice(i, i + 16));
  return out;
}

async function anthropic(res, plan, turnNo) {
  const usage = { input_tokens: 120, cache_creation_input_tokens: 200, cache_read_input_tokens: turnNo > 1 ? 9000 + 400 * turnNo : 0, output_tokens: 1 };
  sseEvent(res, "message_start", { type: "message_start", message: { id: `msg_mock_${seq}`, type: "message", role: "assistant", model: plan.model, content: [], usage } });
  sseEvent(res, "ping", { type: "ping" });
  let i = 0;
  if (plan.refuse) {
    sseEvent(res, "message_delta", { type: "message_delta", delta: { stop_reason: "refusal", stop_details: { type: "refusal", category: "cyber", explanation: "mock refusal" } }, usage: { output_tokens: 0 } });
    sseEvent(res, "message_stop", { type: "message_stop" });
    return;
  }
  if (plan.text) {
    sseEvent(res, "content_block_start", { type: "content_block_start", index: i, content_block: { type: "text", text: "" } });
    for (const p of pieces(plan.text)) {
      if (res.destroyed) return;
      sseEvent(res, "content_block_delta", { type: "content_block_delta", index: i, delta: { type: "text_delta", text: p } });
      if (plan.slowMs) await sleep(plan.slowMs);
    }
    sseEvent(res, "content_block_stop", { type: "content_block_stop", index: i });
    i++;
  }
  if (plan.tool) {
    const json = JSON.stringify(plan.tool.input);
    sseEvent(res, "content_block_start", { type: "content_block_start", index: i, content_block: { type: "tool_use", id: `toolu_mock_${seq}`, name: plan.tool.name, input: {} } });
    for (const p of pieces(json)) sseEvent(res, "content_block_delta", { type: "content_block_delta", index: i, delta: { type: "input_json_delta", partial_json: p } });
    sseEvent(res, "content_block_stop", { type: "content_block_stop", index: i });
  }
  sseEvent(res, "message_delta", { type: "message_delta", delta: { stop_reason: plan.tool ? "tool_use" : "end_turn" }, usage: { output_tokens: 40 } });
  sseEvent(res, "message_stop", { type: "message_stop" });
}

async function chat(res, plan, turnNo) {
  const base = { id: `chatcmpl-mock-${seq}`, object: "chat.completion.chunk", created: 0, model: plan.model };
  const chunk = (choice) => sseEvent(res, null, { ...base, choices: [{ index: 0, ...choice }] });
  if (plan.refuse) {
    chunk({ delta: {}, finish_reason: "content_filter" });
  } else {
    if (plan.text) {
      for (const p of pieces(plan.text)) {
        chunk({ delta: { content: p }, finish_reason: null });
        if (plan.slowMs) await sleep(plan.slowMs);
      }
    }
    if (plan.tool) {
      const json = JSON.stringify(plan.tool.input);
      chunk({ delta: { tool_calls: [{ index: 0, id: `call_mock_${seq}`, type: "function", function: { name: plan.tool.name, arguments: "" } }] }, finish_reason: null });
      for (const p of pieces(json)) chunk({ delta: { tool_calls: [{ index: 0, function: { arguments: p } }] }, finish_reason: null });
    }
    chunk({ delta: {}, finish_reason: plan.tool ? "tool_calls" : "stop" });
  }
  sseEvent(res, null, { ...base, choices: [], usage: { prompt_tokens: 9000, completion_tokens: 40, prompt_tokens_details: { cached_tokens: turnNo > 1 ? 8000 : 0 } } });
  res.write("data: [DONE]\n\n");
}

async function responses(res, plan, turnNo) {
  let n = 0;
  const ev = (type, data) => sseEvent(res, type, { type, ...data, sequence_number: n++ });
  ev("response.created", { response: { id: `resp_mock_${seq}`, status: "in_progress", model: plan.model, output: [] } });
  const output = [];
  if (plan.refuse) {
    const item = { id: `msg_${seq}`, type: "message", role: "assistant", status: "completed", content: [{ type: "refusal", refusal: "mock refusal" }] };
    ev("response.refusal.delta", { item_id: item.id, output_index: 0, content_index: 0, delta: "mock refusal" });
    output.push(item);
  } else {
    if (plan.text) {
      const item = { id: `msg_${seq}`, type: "message", role: "assistant", status: "completed", phase: "final_answer", content: [{ type: "output_text", text: plan.text, annotations: [] }] };
      ev("response.output_item.added", { output_index: output.length, item: { ...item, status: "in_progress", content: [] } });
      for (const p of pieces(plan.text)) {
        ev("response.output_text.delta", { item_id: item.id, output_index: output.length, content_index: 0, delta: p });
        if (plan.slowMs) await sleep(plan.slowMs);
      }
      ev("response.output_item.done", { output_index: output.length, item });
      output.push(item);
    }
    if (plan.tool) {
      const args = JSON.stringify(plan.tool.input);
      const item = { id: `fc_${seq}`, type: "function_call", call_id: `call_mock_${seq}`, name: plan.tool.name, arguments: args, status: "completed" };
      ev("response.output_item.added", { output_index: output.length, item: { ...item, arguments: "" } });
      for (const p of pieces(args)) ev("response.function_call_arguments.delta", { item_id: item.id, output_index: output.length, delta: p });
      ev("response.function_call_arguments.done", { item_id: item.id, output_index: output.length, arguments: args });
      ev("response.output_item.done", { output_index: output.length, item });
      output.push(item);
    }
  }
  ev("response.completed", {
    response: {
      id: `resp_mock_${seq}`, status: "completed", model: plan.model, output,
      usage: { input_tokens: 9000, input_tokens_details: { cached_tokens: turnNo > 1 ? 8000 : 0 }, output_tokens: 40, output_tokens_details: { reasoning_tokens: 0 } },
    },
  });
}

// --- the server ------------------------------------------------------------------

const server = http.createServer((req, res) => {
  const chunks = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", async () => {
    seq++;
    const path = (req.url ?? "").split("?")[0];
    const format = path.endsWith("/messages") ? "anthropic" : path.endsWith("/chat/completions") ? "chat" : path.endsWith("/responses") ? "responses" : null;
    if (req.method !== "POST" || !format) {
      res.writeHead(404, { "content-type": "application/json" }).end(JSON.stringify({ error: { message: `no such endpoint ${path}` } }));
      return;
    }
    let body;
    try {
      body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch {
      res.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({ error: { message: "body is not JSON" } }));
      return;
    }
    if (DUMP) writeFileSync(join(DUMP, `req-${String(seq).padStart(3, "0")}.json`), JSON.stringify(body, null, 1));
    const list = items(format, body);
    const turnNo = list.filter((x) => x.role === "assistant").length + 1;
    const keyHeader = req.headers["x-api-key"] || req.headers.authorization ? "present" : "absent";
    const cache = format === "anthropic"
      ? ` system-breakpoint=${body.system?.[0]?.cache_control ? "yes" : "NO"} auto-cache=${body.cache_control ? "yes" : "NO"}`
      : format === "responses" ? ` store=${body.store}` : "";
    console.error(`[mock] #${seq} ${format} model=${body.model} items=${list.length} roles=${list.map((x) => x.role[0]).join("")} tools=${(body.tools ?? []).length}${cache} key-header=${keyHeader}`);
    const plan = { ...decide(list), model: body.model };
    res.on("error", () => {}); // the app dropped the stream (Stop)
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "close" });
    req.socket.setNoDelay(true);
    try {
      if (format === "anthropic") await anthropic(res, plan, turnNo);
      else if (format === "chat") await chat(res, plan, turnNo);
      else await responses(res, plan, turnNo);
    } catch (e) {
      console.error(`[mock] #${seq} write failed: ${e.message}`);
    }
    res.end();
  });
});

server.listen(PORT, "127.0.0.1", () => console.error(`[mock] provider on http://127.0.0.1:${PORT} (Anthropic at /v1/messages; OpenAI formats under /v1)`));
