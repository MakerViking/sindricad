// The app half of the AI-control eval harness: the real SindriCAD frontend
// (vite dev build of this branch) on the real sidecar, in headless chromium,
// behind a stand-in for the Tauri broker (src-tauri/src/agent_ipc.rs) that the
// REAL sindri-mcp shim connects to. Nothing touches the desktop: no window, no
// input injection.
//
//   Claude Code --stdio--> sindri-mcp (real binary) --unix socket--> THIS
//     --> page.evaluate(window.__sindri.agent.call) = bridge.answer, the function
//         the broker's `agent://request` listener calls in the real shell.
//
// What the stand-in broker does, as agent_ipc.rs does: one JSON line per request
// {token, id, tool, params, client}; the token is compared on EVERY line and a
// bad one answers `unauthorized` and closes; `writes` is the user's Settings
// switch (ON here, for the harness only); a request the page has not answered in
// 180 s answers `timedOut`; the reply is the page's body with the client's id.
// What it does NOT do: the write wall (moot with writes on), Stop/rotation, the
// audit file, the 0700 directory and 0600 handshake permissions (it writes them
// the same way but they are not what is under test), Windows pipes.
//
// The "user": clicks Allow on every approval chip, a second after it appears
// (logged to approvals.jsonl). Never Deny, never "for this session".
//
// The document: an empty new document whose current path is --save; doc_save is
// routed to a writer that stores the document JSON there (the real app writes a
// .sindri zip through Rust; the document inside it is the same store.toJSON()).
// Every save is also kept as saves/<n>.json.
//
// Control endpoint (HTTP on 127.0.0.1:<ctl>): GET /snapshot -> the live document
// JSON; GET /state -> busy, undo depth, building; POST /call {tool,args} (for the
// checker and scripted controls; NOT given to the cold model).
//
// Usage: node cold_app.cjs --url http://localhost:5461 --token evaltok \
//          --sock /tmp/x/agent.sock --handshake /tmp/x/handshake.json \
//          --log /tmp/x/log --save /tmp/x/enclosure.sindri --ctl 5462 [--load doc.json]
const fs = require("fs");
const net = require("net");
const http = require("http");
const path = require("path");
const crypto = require("crypto");
const { chromium } = require(path.join(__dirname, "../../../node_modules/playwright-core"));

const argv = process.argv.slice(2);
const opt = (k, d) => { const i = argv.indexOf(`--${k}`); return i >= 0 ? argv[i + 1] : d; };
const URL = opt("url"), TOKEN = opt("token", "evaltok"), SOCK = opt("sock"), HS = opt("handshake");
const LOG = opt("log"), SAVE = opt("save"), CTL = Number(opt("ctl")), LOAD = opt("load");
const TIMEOUT_MS = 180_000; // agent_ipc.rs REQUEST_TIMEOUT
fs.mkdirSync(path.join(LOG, "saves"), { recursive: true });
fs.writeFileSync(path.join(LOG, "cold_app.pid"), String(process.pid)); // kill by THIS pid
const log = (f, o) => fs.appendFileSync(path.join(LOG, f), JSON.stringify({ at: new Date().toISOString(), ...o }) + "\n");
let saves = 0;

(async () => {
  const browser = await chromium.launch({
    executablePath: "/usr/bin/chromium",
    args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--no-sandbox"],
  });
  // the timer and the servers keep node alive past playwright's own SIGTERM
  // handling: exit explicitly, after the browser is gone
  for (const sig of ["SIGTERM", "SIGINT"]) process.on(sig, () => { browser.close().finally(() => process.exit(0)); setTimeout(() => process.exit(0), 5000); });
  const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
  page.on("pageerror", (e) => log("page.jsonl", { pageerror: e.message }));
  page.on("console", (m) => { if (m.type() === "error") log("page.jsonl", { console: m.text().slice(0, 2000) }); });
  await page.exposeFunction("__evalWriteSave", (p, json) => {
    saves += 1;
    fs.writeFileSync(p, json);
    fs.writeFileSync(path.join(LOG, "saves", `${String(saves).padStart(2, "0")}.json`), json);
    log("saves.jsonl", { n: saves, path: p, bytes: json.length });
    return null;
  });
  await page.goto(`${URL}/?token=${TOKEN}`, { waitUntil: "domcontentloaded" });
  await page.waitForFunction(() => !!window.__sindri?.agent, null, { timeout: 60000 });
  await page.keyboard.press("Escape"); // the startup welcome counts as busy
  await page.waitForTimeout(500);
  if (LOAD) {
    await page.evaluate((j) => window.__sindri.store.load(j), fs.readFileSync(LOAD, "utf8"));
  }
  // Harness-only switches, on the live deps object (never committed to the shipped
  // flag): this build offers edits (tools/list includes the write tools), and Save
  // writes where the harness can read it.
  await page.evaluate((savePath) => {
    const deps = window.__sindri.agent.state.deps;
    deps.writesAvailable = true;
    const store = window.__sindri.store;
    store.markSaved(savePath);
    deps.files = {
      ...deps.files,
      save: async () => {
        const err = await window.__evalWriteSave(store.filePath, store.toJSON());
        if (err) return err;
        store.markSaved(store.filePath);
        return null;
      },
    };
  }, SAVE);
  await page.waitForFunction(() => !window.__sindri.store.buildState.building, null, { timeout: 120000 });
  const busy = await page.evaluate(() => window.__sindri.toolBusy());
  if (busy) throw new Error("the app is busy at start (welcome screen still open?)");

  // the user: Allow on every chip, a second after it appears
  setInterval(async () => {
    try {
      const card = await page.$(".agent-approval");
      if (!card) return;
      const lines = await card.$$eval("li", (ls) => ls.map((l) => l.textContent));
      const head = await card.evaluate((c) => c.textContent.slice(0, 400));
      await page.waitForTimeout(1000);
      const allow = await card.$(".agent-allow");
      if (allow) {
        await allow.click();
        log("approvals.jsonl", { allowed: lines, card: head });
      }
    } catch (e) { log("approvals.jsonl", { error: String(e) }); }
  }, 1500);

  const callPage = (tool, params, client) =>
    page.evaluate(([t, p, c]) => window.__sindri.agent.call(t, p, { writes: true, client: c }), [tool, params ?? {}, client]);

  // --- the stand-in broker --------------------------------------------------
  try { fs.unlinkSync(SOCK); } catch {}
  const server = net.createServer((conn) => {
    let buf = "";
    conn.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        if (!line.trim()) continue;
        let req;
        try { req = JSON.parse(line); } catch (e) {
          conn.write(JSON.stringify({ id: null, ok: false, error: { code: "badRequest", message: `not a request: ${e}` } }) + "\n");
          continue;
        }
        const good = typeof req.token === "string" && req.token.length === TOKEN_HS.length
          && crypto.timingSafeEqual(Buffer.from(req.token), Buffer.from(TOKEN_HS));
        if (!good) {
          conn.end(JSON.stringify({ id: req.id, ok: false, error: { code: "unauthorized", message: "bad token" } }) + "\n");
          return;
        }
        const t0 = Date.now();
        const timer = new Promise((res) => setTimeout(() => res({ ok: false, error: { code: "timedOut", message: `the app did not answer within ${TIMEOUT_MS / 1000}s — it may be mid-rebuild on a large document` } }), TIMEOUT_MS));
        Promise.race([callPage(req.tool, req.params, req.client ?? null), timer])
          .catch((e) => ({ ok: false, error: { code: "bridgeUnavailable", message: String(e) } }))
          .then((reply) => {
            log("calls.jsonl", { tool: req.tool, client: req.client, params: req.params, seconds: (Date.now() - t0) / 1000, reply });
            conn.write(JSON.stringify({ ...reply, id: req.id }) + "\n");
          });
      }
    });
    conn.on("error", () => {});
  });
  const TOKEN_HS = crypto.randomBytes(32).toString("hex");
  await new Promise((res) => server.listen(SOCK, res));
  fs.chmodSync(SOCK, 0o600);
  fs.writeFileSync(HS, JSON.stringify({ version: 1, socket: SOCK, token: TOKEN_HS, pid: process.pid }, null, 2), { mode: 0o600 });

  // --- control endpoint (harness and checker only) ---------------------------
  http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", async () => {
      let out;
      try {
        if (req.url === "/snapshot") {
          out = await page.evaluate(() => window.__sindri.store.toJSON());
          res.writeHead(200, { "content-type": "application/json" });
          res.end(out);
          return;
        }
        if (req.url === "/state") {
          out = await page.evaluate(() => ({ busy: window.__sindri.toolBusy(), building: window.__sindri.store.buildState.building,
            dirty: window.__sindri.store.dirty, filePath: window.__sindri.store.filePath, saves: 0 }));
          out.saves = saves;
        } else if (req.url === "/new") {
          // controls only: a fresh document at the same save path
          out = await page.evaluate(async (savePath) => {
            const s = window.__sindri.store;
            s.newDocument();
            s.markSaved(savePath);
            return { ok: true, features: s.document.features.length };
          }, SAVE);
        } else if (req.url === "/load") {
          // controls only: replace the document with a hand-edited one (the
          // "sketch left behind" negative strips a sketch's face anchor), same save path
          out = await page.evaluate(async ([text, savePath]) => {
            const s = window.__sindri.store;
            s.load(text);
            s.markSaved(savePath);
            const g = s.generation;
            await window.__sindri.agent.call("build.status", { waitFor: g });
            return { ok: true, features: s.document.features.length };
          }, [body, SAVE]);
        } else if (req.url === "/call") {
          const { tool, args } = JSON.parse(body || "{}");
          const t0 = Date.now();
          out = await callPage(tool, args, "eval-harness");
          // logged like a broker call, so the checker's edit check sees scripted controls too
          log("calls.jsonl", { tool, client: "eval-harness", params: args, seconds: (Date.now() - t0) / 1000, reply: out, via: "ctl" });
        } else { res.writeHead(404); res.end(); return; }
      } catch (e) { out = { error: String(e) }; }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(out));
    });
  }).listen(CTL, "127.0.0.1", () => console.log(`READY ctl=${CTL} sock=${SOCK}`));
})().catch((e) => { console.error(e); process.exit(2); });
