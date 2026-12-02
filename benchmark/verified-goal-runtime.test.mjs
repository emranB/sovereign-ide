import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { once } from "node:events";
import { test } from "node:test";

const tiers = ["gemma4:12b-it-qat", "gemma4:26b-a4b-it-qat", "gemma4:31b-it-qat"];

test("real Kilo request disables thinking on first attempt at every tier", async t => {
  const firstRequests = new Map();
  const provider = createServer(async (req, res) => {
    function json(value) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(value));
    }
    if (req.url === "/api/tags") return json({ models: tiers.map(name => ({ name })) });
    if (req.url === "/api/generate") return json({ done: true });
    if (req.url === "/v1/models") {
      return json({ object: "list", data: tiers.map(id => ({ id, object: "model" })) });
    }
    if (req.url !== "/v1/chat/completions") {
      res.writeHead(404).end();
      return;
    }
    let body = "";
    for await (const chunk of req) body += chunk;
    const input = JSON.parse(body);
    if (!firstRequests.has(input.model)) firstRequests.set(input.model, input.reasoning_effort);
    const header = { id: "chatcmpl-fixture", object: "chat.completion.chunk", created: 1, model: input.model };
    const frame = (delta, finish_reason = null) =>
      "data: " + JSON.stringify({ ...header, choices: [{ index: 0, delta, finish_reason }] }) + "\n\n";
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(frame({ role: "assistant", content: "I need more information before making an edit." }));
    res.write(frame({}, "stop"));
    res.end("data: [DONE]\n\n");
  });
  provider.listen(0, "127.0.0.1");
  await once(provider, "listening");
  t.after(() => provider.close());
  const processHandle = spawn(process.execPath, [
    new URL("./run.mjs", import.meta.url).pathname, tiers[1],
  ], {
    env: {
      ...process.env,
      BENCH_VERIFIED_GOAL: "1",
      OLLAMA_BENCH_URL: "http://127.0.0.1:" + provider.address().port,
    },
    stdio: ["ignore", "pipe", "pipe"],
    signal: AbortSignal.timeout(45_000),
  });
  let stdout = "", stderr = "";
  processHandle.stdout.setEncoding("utf8").on("data", chunk => { stdout += chunk; });
  processHandle.stderr.setEncoding("utf8").on("data", chunk => { stderr += chunk; });
  const [code] = await once(processHandle, "close");
  assert.equal(code, 0, stderr);
  assert.ok(stdout.trim(), stderr);
  const result = JSON.parse(stdout.trim().split("\n").at(-1));
  assert.equal(result.verifierStatus, "deadlock", stdout + stderr);
  assert.deepEqual([...firstRequests], tiers.map(model => [model, "none"]), stderr);
  assert.equal(result.passed, false);
});
