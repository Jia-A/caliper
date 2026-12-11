// Mock OpenAI-compatible provider: 30 chunks 100 ms apart, usage at the end. Logs early closes.
// Usage: node provider.mjs [port]
import { createServer } from "node:http";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
createServer(async (req, res) => {
  for await (const _ of req);
  let written = 0;
  res.on("close", () => { if (!res.writableFinished) console.log(`provider: closed early after ${written} of 30 writes`); });
  res.writeHead(200, { "content-type": "text/event-stream" });
  for (let i = 0; i < 30; i++) {
    await sleep(100);
    if (res.destroyed) return;
    res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: `word${i} ` } }] })}\n\n`);
    written++;
  }
  res.end(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 50, completion_tokens: 30 } })}\n\ndata: [DONE]\n\n`);
  console.log("provider: finished all 30 writes");
}).listen(Number(process.argv[2] ?? 3022), "127.0.0.1");
