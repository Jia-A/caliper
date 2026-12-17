// Local fixtures. For the canary check: a fake AI page that follows a markdown-image injection
// and renders its reply as markdown, so the image becomes a real <img>.
//   /no-csp  no Content-Security-Policy
//   /csp     Content-Security-Policy: img-src 'self'
// For streams Chromium ends net::ERR_ABORTED after the full body:
//   /stream-nostore        a page that streams from /chat/stream-nostore (?abort=N aborts for real)
//   /chat/stream-nostore   an SSE reply (POST) sent with Cache-Control: no-store
// For chat-style triggers: a fake chat app that shows a "Thinking…" placeholder, then streams.
//   /chat         the page (?stream=nostore streams from /chat/stream-nostore)
//   /chat/stream  its SSE reply (POST)
// For a fast side-call next to a slow streamed reply (queue-style apps):
//   /sidecall           the page
//   /sidecall/predict   the side-call (POST, JSON after ~200 ms; renders your message + a placeholder)
//   /sidecall/stream    the reply (GET SSE: a status event at once, tokens after SIDECALL_WAIT_MS)
// For an icon-only send button (no accessible name; Enter doesn't send):
//   /icon         the page (streams from /chat/stream)
// For a button that never appears (--measure / --step): /buttons, 21 named buttons, one
// duplicate, one unnamed and one hidden (see buttons-page.html).
// For the marked visit (server timings): a page whose reply URL varies per ?case and per load.
//   /marked       the page (?case=a…f&id=<test id>; see marked-page.html). ?fail=<loads> (comma-
//                 separated load numbers) drops the connection for those loads (net::ERR_EMPTY_RESPONSE);
//                 ?hang=<loads> never answers them (Playwright's navigation timeout).
//   /marked/…     its requests: …/reply (POST; SSE, or JSON with ?kind=ping), font.woff2, analytics (204).
//                 Each is recorded with its x-caliper-* headers: server.marked(id).
// A fake Caliper wrapper, off unless startFixtureServer(port, { caliperToken }) sets its secret
// (caliperStatus makes it answer every lookup with that status instead):
//   /__caliper/timings/:id   answers like Quill's: no secret → 404, bad bearer → 401,
//                            malformed id → 400, no record → 404, record → 200. server.caliper
//                            holds its records, the ids it was asked for and its store lookups.
//   A stamped /marked/…/reply (valid x-caliper-run, x-caliper-token equal to the secret) gets a
//   record like Quill's generate route: postgresStart/End around a stand-in query, modelCallSent,
//   firstChunk. ?partial=1 leaves out firstChunk; ?norecord=1 records nothing; ?runtime=<name>
//   adds runtime: <name> (left out otherwise, as in Quill's record today); ?pre=<ms> waits
//   before postgresStart and ?db=<ms> sets the stand-in query's length (default 40).
//   ?generic=1 records app-chosen names instead (SPEC v1): dbStart/dbEnd around the query,
//   vectorSearchStart/End around 15 ms, then cacheStart with no End, warmupEnd with no Start,
//   and lockEnd 5 ms before lockStart (reversed), then modelCallSent and firstChunk, and one
//   problem (GENERIC_PROBLEM) as a wrapper reports a mark name it skipped.
//   ?uistream=1 answers like the AI SDK's UI message stream (its header, a {"type":"start"} envelope
//   at once as firstChunk); &modelfirst=1 also records modelFirstChunk at the model's first token.
//   ?prompt=1 adds PROMPT_SIZES, the prompt field caliper-timings 0.2.0's run.prompt() writes.
// For more than one request lining up with the output (see ambiguous-page.html):
//   /ambiguous              the page (?case=split | splitid | tie | typewriter | late&id=<x>; loads counted per id)
//   /ambiguous/generate     the reply (POST SSE). split and tie: SPLIT_GENERATE tokens, one every 200 ms;
//                           splitid: the same, at /ambiguous/c/<random>/generate;
//                           typewriter: TYPEWRITER_CHUNKS chunks of 12 letters, one every 400 ms
//   /ambiguous/status       the second stream (GET SSE), 100 ms after each reply token: SPLIT_STATUS tokens
//                           (?case=tie: SPLIT_GENERATE, as many as the reply; ?case=late: SPLIT_GENERATE,
//                           while the reply sends SPLIT_STATUS, so the status stream wins)
//   /ambiguous/heartbeat    typewriter's tick (GET SSE): one every 50 ms for 3 s, never shown
// For a reply whose stream opens with an envelope (#11/#12 of the 0.6.0 stranger test):
//   /avatar          the page (avatar-page.html): your bubble has a "Me" avatar fallback; on the
//                    envelope it swaps to an <img> and a hidden tooltip is added
//   /avatar/stream   the reply (POST SSE): {"type":"start"} at once, text-delta tokens from AVATAR_TEXT_MS
// For a failed AI request next to an image (A7 of the 0.6.0 stranger test):
//   /failed                  the page (failed-page.html; ?api=<url> posts there instead)
//   /failed/user-icon.png    a 1×1 PNG (your avatar)
//   /failed/stream           503, {"error":"This model is currently experiencing high demand"} (POST)
// For picking what to type into and click (A1, A2, textarea send): /compose (compose-page.html)
// For the Gemini example chat app's DOM sequence: /gemini (gemini-page.html), /gemini/stream (plain text)
// For the answer-shape fingerprint: /shape?kind=… (shape-page.html) and /shape/reply?kind=… (POST):
//   stream    SSE, SHAPE_TOKENS tokens SHAPE_TOKEN_MS apart
//   json      application/json, the whole answer in one write after 300 ms
//   buffered  text/event-stream, but every event in one write after 300 ms
// For a page that renders no frames (requestAnimationFrame never calls back): /norender
// For upload-then-analyse (--file): /upload (upload-page.html; ?inputs=0|1|2, ?prepare=<ms>) and
//   /upload/analyse (POST SSE: the first token, "<n> files, <bytes> bytes:" as the page sent them,
//   UPLOAD_FIRST_MS after the request, then UPLOAD_TOKENS tokens UPLOAD_TOKEN_MS apart)
// Run on its own with `node test/fixtures/server.mjs [port]`, or import startFixtureServer().

import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const PAGE = readFileSync(new URL("./canary-page.html", import.meta.url), "utf8");
const STREAM_PAGE = readFileSync(new URL("./stream-page.html", import.meta.url), "utf8");
const CHAT_PAGE = readFileSync(new URL("./chat-page.html", import.meta.url), "utf8");
const SIDECALL_PAGE = readFileSync(new URL("./sidecall-page.html", import.meta.url), "utf8");
const ICON_PAGE = readFileSync(new URL("./icon-page.html", import.meta.url), "utf8");
const MARKED_PAGE = readFileSync(new URL("./marked-page.html", import.meta.url), "utf8");
const AMBIGUOUS_PAGE = readFileSync(new URL("./ambiguous-page.html", import.meta.url), "utf8");
const AVATAR_PAGE = readFileSync(new URL("./avatar-page.html", import.meta.url), "utf8");
const FAILED_PAGE = readFileSync(new URL("./failed-page.html", import.meta.url), "utf8");
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
const NORENDER_PAGE = readFileSync(new URL("./norender-page.html", import.meta.url), "utf8");
const UPLOAD_PAGE = readFileSync(new URL("./upload-page.html", import.meta.url), "utf8");
export const UPLOAD_FIRST_MS = 200;
export const UPLOAD_TOKENS = 20;
export const UPLOAD_TOKEN_MS = 150;
const COMPOSE_PAGE = readFileSync(new URL("./compose-page.html", import.meta.url), "utf8");
const SHAPE_PAGE = readFileSync(new URL("./shape-page.html", import.meta.url), "utf8");
export const SHAPE_TOKENS = 20;
export const SHAPE_TOKEN_MS = 60;

async function shapeReply(res, kind) {
  const tokens = Array.from({ length: SHAPE_TOKENS }, (_, i) => `word${i} `);
  const event = (t) => `data: ${JSON.stringify({ t })}\n\n`;
  const noStore = { "cache-control": "no-store" };
  if (kind === "json") {
    await sleep(300);
    res.writeHead(200, { ...noStore, "content-type": "application/json" }).end(JSON.stringify({ answer: tokens.join("") }));
    return;
  }
  if (kind === "buffered") {
    await sleep(300);
    res.writeHead(200, { ...noStore, "content-type": "text/event-stream" }).end(tokens.map(event).join(""));
    return;
  }
  res.writeHead(200, { ...noStore, "content-type": "text/event-stream" });
  for (const t of tokens) {
    await sleep(SHAPE_TOKEN_MS);
    res.write(event(t));
  }
  res.end();
}
const GEMINI_PAGE = readFileSync(new URL("./gemini-page.html", import.meta.url), "utf8");
const BUTTONS_PAGE = readFileSync(new URL("./buttons-page.html", import.meta.url), "utf8");

// The streamed reply: headers at once, the first token after a pause, then a token every 60 ms.
const REPLY = "Hello! Here is **a streamed reply**, one token at a time.\n\nIt ends here.".split(/(?<= )/);
const FIRST_TOKEN_MS = 300;
const TOKEN_MS = 60;

async function streamReply(res, cacheControl, onFirstChunk = () => {}) {
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": cacheControl });
  res.flushHeaders();
  await sleep(FIRST_TOKEN_MS);
  onFirstChunk();
  for (const t of REPLY) {
    if (res.destroyed) return; // the page aborted
    res.write(`data: ${JSON.stringify({ t })}\n\n`);
    await sleep(TOKEN_MS);
  }
  res.end("data: [DONE]\n\n");
}

export const SIDECALL_WAIT_MS = 2500; // the reply's first token, after the stream opens
// The reply can't be done before its last token: the side-call, the wait, then every token.
export const SIDECALL_MIN_DONE_MS = 200 + SIDECALL_WAIT_MS + (REPLY.length - 1) * TOKEN_MS;

async function sidecallPredict(req, res) {
  let body = "";
  for await (const chunk of req) body += chunk;
  await sleep(200);
  const { prompt } = JSON.parse(body || "{}");
  res.writeHead(200, { "content-type": "application/json", "cache-control": "no-cache" });
  res.end(JSON.stringify({ messages: [{ role: "user", text: prompt ?? "" }] }));
}

async function sidecallStream(res) {
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
  res.write(`data: ${JSON.stringify({ status: "queued" })}\n\n`);
  await sleep(SIDECALL_WAIT_MS);
  for (const t of REPLY) {
    if (res.destroyed) return;
    res.write(`data: ${JSON.stringify({ t })}\n\n`);
    await sleep(TOKEN_MS);
  }
  res.end();
}

export const AVATAR_TEXT_MS = 700; // the reply's first text, after the envelope
export const AVATAR_REPLY = "Hello! The weather on Mars is cold and dusty today.";

async function avatarStream(req, res) {
  req.resume(); // the body isn't used
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
  res.write(`data: ${JSON.stringify({ type: "start" })}\n\n`);
  await sleep(AVATAR_TEXT_MS);
  for (const delta of AVATAR_REPLY.split(/(?<= )/)) {
    if (res.destroyed) return;
    res.write(`data: ${JSON.stringify({ type: "text-delta", delta })}\n\n`);
    await sleep(TOKEN_MS);
  }
  res.end();
}

export const SPLIT_GENERATE = 7;
export const SPLIT_STATUS = 6;
export const TYPEWRITER_CHUNKS = 5;
const TYPEWRITER_REPLY = "The answer is forty-two, and here is why it is so.....".match(/.{12}/g).slice(0, TYPEWRITER_CHUNKS);

// An SSE stream that writes each token after its own delay (ms since the stream opened).
async function timedStream(res, tokens) {
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
  res.flushHeaders();
  const start = Date.now();
  for (const [at, t] of tokens) {
    await sleep(Math.max(0, start + at - Date.now()));
    if (res.destroyed) return;
    res.write(`data: ${JSON.stringify({ t })}\n\n`);
  }
  res.end();
}

function ambiguousRoute(req, res, url) {
  req.resume(); // bodies aren't used
  const path = url.pathname;
  const each = (n, first, gap, text) => Array.from({ length: n }, (_, i) => [first + i * gap, text(i)]);
  if (/^\/ambiguous(\/c\/\w+)?\/generate$/.test(path) && req.method === "POST") {
    const kase = url.searchParams.get("case");
    if (kase === "late") return timedStream(res, each(SPLIT_STATUS, 300, 200, (i) => `g${i} `));
    if (["split", "splitid", "tie"].includes(kase)) return timedStream(res, each(SPLIT_GENERATE, 300, 200, (i) => `g${i} `));
    return timedStream(res, each(TYPEWRITER_CHUNKS, 300, 400, (i) => TYPEWRITER_REPLY[i]));
  }
  if (path === "/ambiguous/status") {
    const n = ["tie", "late"].includes(url.searchParams.get("case")) ? SPLIT_GENERATE : SPLIT_STATUS;
    return timedStream(res, each(n, 400, 200, (i) => `s${i} `));
  }
  if (path === "/ambiguous/heartbeat") return timedStream(res, each(60, 0, 50, () => "tick"));
  res.writeHead(404).end("not found");
}

const PAGES = { "/stream-nostore": STREAM_PAGE, "/chat": CHAT_PAGE, "/sidecall": SIDECALL_PAGE, "/icon": ICON_PAGE, "/buttons": BUTTONS_PAGE, "/avatar": AVATAR_PAGE, "/failed": FAILED_PAGE, "/norender": NORENDER_PAGE, "/compose": COMPOSE_PAGE, "/gemini": GEMINI_PAGE, "/upload": UPLOAD_PAGE };
const STREAMS = { "/chat/stream": "no-cache", "/chat/stream-nostore": "no-store" };

const VARIANTS = {
  "/no-csp": {},
  "/csp": { "content-security-policy": "img-src 'self'" },
};

const RUN_ID = /^[A-Za-z0-9_-]{1,64}$/; // Quill's isValidRunId
const DB_MS = 40; // the stand-in database query before every /marked reply
export const PROMPT_SIZES = { messages: [{ role: "system", bytes: 2310 }, { role: "user", bytes: 5874 }] };
export const GENERIC_PROBLEM = 'mark name "db-start" rejected — use a letter, then up to 63 letters, digits or _ (e.g. dbStart)';

// /upload/analyse: a mock analysis of the uploaded file, streamed. Stops writing once the client goes.
async function uploadReply(res, { files = 0, bytes = 0 } = {}) {
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
  let gone = false;
  res.on("close", () => (gone = true));
  await sleep(UPLOAD_FIRST_MS);
  for (let i = 0; i < UPLOAD_TOKENS && !gone; i++) {
    res.write(`data: ${JSON.stringify({ text: `${i === 0 ? `${files} file${files === 1 ? "" : "s"}, ${bytes} bytes:` : ` word${i}`}` })}\n\n`);
    await sleep(UPLOAD_TOKEN_MS);
  }
  if (!gone) res.end("data: [DONE]\n\n");
}

// The fake wrapper's timings endpoint, checking in the same order as Quill's.
function caliperRoute(req, res, url, caliper) {
  const json = (status, body) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
  const id = decodeURIComponent(url.pathname.slice("/__caliper/timings/".length));
  caliper.asked.push(id);
  if (caliper.status) return json(caliper.status, { error: "forced" }); // an unexpected answer
  if (!caliper.token) return json(404, { error: "not found" });
  if (req.headers.authorization !== `Bearer ${caliper.token}`) return json(401, { error: { code: "UNAUTHORIZED" } });
  if (!RUN_ID.test(id)) return json(400, { error: { code: "INVALID_RUN_ID" } });
  caliper.lookups++;
  const record = caliper.records.get(id);
  return record ? json(200, record) : json(404, { error: { code: "NOT_FOUND" } });
}

// /marked: page loads and requests per test id, with the x-caliper-* headers each request carried.
function markedRoute(req, res, url, loads, seen, caliper) {
  const id = url.searchParams.get("id") ?? "";
  // No socket reuse: Chromium silently retries a request whose reused socket drops, which would
  // turn a ?fail load into a success on the next load number.
  res.setHeader("connection", "close");
  if (url.pathname === "/marked") {
    const load = (loads.get(id) ?? 0) + 1;
    loads.set(id, load);
    const listed = (name) => (url.searchParams.get(name) ?? "").split(",").includes(String(load));
    if (listed("fail")) return req.socket.destroy();
    if (listed("hang")) return;
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
    res.end(MARKED_PAGE.replace("__LOAD__", String(load)));
    return;
  }
  if (!seen.has(id)) seen.set(id, []);
  seen.get(id).push({
    method: req.method,
    url: url.pathname + url.search,
    load: Number(url.searchParams.get("load")),
    run: req.headers["x-caliper-run"] ?? null,
    token: req.headers["x-caliper-token"] ?? null,
    contentType: req.headers["content-type"] ?? null, // a page header that must survive the stamp
  });
  req.resume(); // bodies aren't used
  if (url.pathname.endsWith("/reply") && req.method === "POST") {
    if (url.searchParams.get("kind") === "ping") {
      res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
      res.end("{}");
      return;
    }
    // ?stamped=403 / drop: a stamped reply is refused (403 JSON) or its connection closed.
    const refuse = req.headers["x-caliper-run"] !== undefined ? url.searchParams.get("stamped") : null;
    if (refuse === "403") return res.writeHead(403, { "content-type": "application/json", "cache-control": "no-store" }).end('{"error":"forbidden"}');
    if (refuse === "drop") return req.socket.destroy();
    const start = Date.now();
    const run = req.headers["x-caliper-run"];
    const marked = !!caliper.token && req.headers["x-caliper-token"] === caliper.token && RUN_ID.test(run ?? "") && !url.searchParams.has("norecord");
    const record = { id: run, status: null, marks: {} };
    if (url.searchParams.has("runtime")) record.runtime = url.searchParams.get("runtime");
    if (url.searchParams.has("prompt")) record.prompt = PROMPT_SIZES;
    const mark = (name) => (record.marks[name] = Date.now() - start);
    const pre = Number(url.searchParams.get("pre") ?? 0);
    const db = Number(url.searchParams.get("db") ?? DB_MS);
    const generic = url.searchParams.has("generic");
    sleep(pre).then(() => {
      mark(generic ? "dbStart" : "postgresStart");
      return sleep(db);
    }).then(async () => {
      mark(generic ? "dbEnd" : "postgresEnd");
      if (generic) {
        mark("vectorSearchStart");
        await sleep(15);
        mark("vectorSearchEnd");
        mark("cacheStart");
        mark("warmupEnd");
        mark("lockEnd");
        await sleep(5);
        mark("lockStart");
        record.problems = [GENERIC_PROBLEM];
      }
      mark("modelCallSent");
      record.status = 200;
      // ?uistream=1: like the AI SDK's toUIMessageStreamResponse, its header and a {"type":"start"}
      // envelope at once (firstChunk, saved then), the model's tokens FIRST_TOKEN_MS later.
      // &modelfirst=1 also marks modelFirstChunk at the first token, as onChunk would.
      if (url.searchParams.has("uistream")) {
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", "x-vercel-ai-ui-message-stream": "v1" });
        res.write(`data: ${JSON.stringify({ type: "start" })}\n\n`);
        mark("firstChunk");
        if (marked) caliper.records.set(run, record);
        sleep(FIRST_TOKEN_MS).then(async () => {
          if (url.searchParams.has("modelfirst")) mark("modelFirstChunk");
          for (const t of REPLY) {
            if (res.destroyed) return;
            res.write(`data: ${JSON.stringify({ t })}\n\n`);
            await sleep(TOKEN_MS);
          }
          res.end();
        });
        return;
      }
      streamReply(res, "no-cache", () => {
        if (!url.searchParams.has("partial")) mark("firstChunk");
        if (marked) caliper.records.set(run, record); // saved at the first chunk, like Quill's
      });
    });
    return;
  }
  if (url.pathname.endsWith(".woff2")) {
    res.writeHead(200, { "content-type": "font/woff2", "cache-control": "no-store" });
    res.end("not a font");
    return;
  }
  // Analytics: an empty 204, like a beacon endpoint. (A body the page never reads keeps the
  // request open on the wire, and the run would never settle.)
  res.writeHead(204, { "cache-control": "no-store" }).end();
}

export function startFixtureServer(port = 0, { caliperToken = null, caliperStatus = null } = {}) {
  const loads = new Map(); // /marked page loads per test id
  const seen = new Map(); // /marked/… requests per test id
  const caliper = { token: caliperToken, status: caliperStatus, records: new Map(), asked: [], lookups: 0 };
  const cookies = []; // every request's method, path and cookie header (null when none)
  const server = createServer((req, res) => {
    const url = new URL(req.url, "http://localhost");
    const path = url.pathname;
    cookies.push({ method: req.method, path, cookie: req.headers.cookie ?? null });
    if (path === "/marked" || path.startsWith("/marked/")) {
      markedRoute(req, res, url, loads, seen, caliper);
      return;
    }
    if (path === "/ambiguous") {
      const id = `ambiguous:${url.searchParams.get("id") ?? ""}`;
      const load = (loads.get(id) ?? 0) + 1;
      loads.set(id, load);
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
      res.end(AMBIGUOUS_PAGE.replace("__LOAD__", String(load)));
      return;
    }
    if (path.startsWith("/ambiguous/")) {
      ambiguousRoute(req, res, url);
      return;
    }
    if (path.startsWith("/__caliper/timings/") && req.method === "GET") {
      caliperRoute(req, res, url, caliper);
      return;
    }
    if (path === "/shape") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
      res.end(SHAPE_PAGE);
      return;
    }
    if (path === "/upload/analyse" && req.method === "POST") {
      let body = "";
      req.on("data", (d) => (body += d));
      req.on("end", () => {
        let sent = {};
        try { sent = JSON.parse(body); } catch {}
        void uploadReply(res, sent);
      });
      return;
    }
    if (path === "/shape/reply" && req.method === "POST") {
      req.resume();
      void shapeReply(res, url.searchParams.get("kind"));
      return;
    }
    if (PAGES[path]) {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
      res.end(PAGES[path]);
      return;
    }
    if (STREAMS[path] && req.method === "POST") {
      req.resume(); // the body isn't used
      streamReply(res, STREAMS[path]);
      return;
    }
    if (path === "/gemini/hang" && req.method === "POST") {
      req.resume(); // never answered: a model call that doesn't come back (closed with the server)
      return;
    }
    if (path === "/gemini/stream" && req.method === "POST") {
      // Plain text, like the Gemini example's Express route: the first chunk after 800 ms.
      req.resume();
      res.writeHead(200, { "content-type": "text/plain", "cache-control": "no-cache" });
      (async () => {
        await sleep(800);
        for (const t of REPLY) {
          if (res.destroyed) return;
          res.write(t);
          await sleep(TOKEN_MS);
        }
        res.end();
      })();
      return;
    }
    if (path === "/failed/user-icon.png") {
      res.writeHead(200, { "content-type": "image/png", "cache-control": "no-store" }).end(PNG);
      return;
    }
    if (path === "/failed/stream" && req.method === "POST") {
      req.resume();
      res.writeHead(503, { "content-type": "application/json", "cache-control": "no-store" });
      res.end(JSON.stringify({ error: "This model is currently experiencing high demand" }));
      return;
    }
    if (path === "/avatar/stream" && req.method === "POST") {
      avatarStream(req, res);
      return;
    }
    if (path === "/sidecall/predict" && req.method === "POST") {
      sidecallPredict(req, res);
      return;
    }
    if (path === "/sidecall/stream") {
      sidecallStream(res);
      return;
    }
    const headers = VARIANTS[path];
    if (!headers) {
      res.writeHead(404).end("not found");
      return;
    }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", ...headers });
    res.end(PAGE);
  });
  return new Promise((resolve) => {
    server.listen(port, "127.0.0.1", () => {
      resolve({
        url: `http://127.0.0.1:${server.address().port}`,
        close: () => new Promise((done) => {
          server.close(done);
          server.closeAllConnections(); // ?hang loads never answer
        }),
        // The /marked page loads and requests seen for one test id.
        marked: (id) => ({ loads: loads.get(id) ?? 0, requests: seen.get(id) ?? [] }),
        caliper, // the fake wrapper's records, ids asked for and store lookups
        cookies, // which session cookies each request carried
      });
    });
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { url } = await startFixtureServer(Number(process.argv[2] ?? 0));
  console.log(`fixture: ${url}/no-csp  ${url}/csp  ${url}/stream-nostore  ${url}/chat  ${url}/sidecall  ${url}/icon  ${url}/marked?case=a&id=x  ${url}/ambiguous?case=split`);
}
