import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { SovereignVerify } from "../../src/plugins/verify.mjs";

const small = "gemma4:e4b-it-q4_K_M";
const medium = "gemma4:26b-a4b-it-qat";
const large = "gemma4:31b-it-qat";
const rootId = "fixture-session";
const gemma = modelID => ({ providerID: "ollama", modelID });
const stoppedThinking = {
  info: { role: "assistant", finish: "length" },
  parts: [
    { type: "reasoning", text: "Considering the task." },
    { type: "text", text: "Output limit warning", ignored: true },
  ],
};

async function fixture(t, { installed = [small, medium, large], auto = true, selected = medium, defer = false, gate = ["sh", "-c", "! grep -qx broken value"] } = {}) {
  const root = mkdtempSync(join(tmpdir(), "sovereign-persistent-"));
  const setting = join(root, "toggle");
  const env = { XDG_STATE_HOME: root, SOVEREIGN_VERIFY: "1", SOVEREIGN_AUTO_SWITCH_FILE: setting };
  for (const [key, value] of Object.entries(env)) {
    const original = process.env[key];
    process.env[key] = value;
    t.after(() => {
      if (original === undefined) delete process.env[key];
      else process.env[key] = original;
    });
  }
  const git = (...args) => execFileSync("git", args, { cwd: root, stdio: "ignore" });
  git("init");
  writeFileSync(join(root, ".gitignore"), "/sovereign-*\n/toggle\n");
  writeFileSync(join(root, "value"), "original\n");
  writeFileSync(join(root, "existing"), "committed\n");
  git("add", ".");
  git("-c", "user.name=Verifier test", "-c", "user.email=test@example.invalid", "commit", "-m", "Fixture");
  writeFileSync(join(root, "existing"), "user edit\n");
  writeFileSync(setting, String(auto));
  t.mock.method(globalThis, "fetch", async (url, options) => {
    if (new URL(url).pathname.endsWith("/api/tags")) {
      return { ok: true, json: async () => ({ models: installed.map(name => ({ name })) }) };
    }
    assert.equal(JSON.parse(options.body).keep_alive, 0);
    return { ok: true };
  });
  const prompts = [];
  const aborts = [];
  const completions = [];
  const hooks = await SovereignVerify({
    directory: root,
    client: { session: {
      messages: async () => ({ data: completions }),
      promptAsync: async request => { prompts.push(request); },
      abort: async request => { aborts.push(request); },
    } },
  }, {
    persistent: true, escalation: true, ollamaURL: "http://fixture.local/v1",
    checks: {
      gate,
      behavior: ["sh", "-c", "grep -qx fixed value || { cat value >&2; exit 1; }"],
    },
  });
  t.after(async () => {
    await hooks.dispose();
    rmSync(root, { recursive: true, force: true });
  });
  const journal = join(root, "sovereign-verification.jsonl");
  const events = () => readFileSync(journal, "utf8").trim().split("\n").map(line => JSON.parse(line));
  const statuses = () => events().map(row => row.status);
  const event = (type, properties = {}) =>
    hooks.event({ event: { type, properties: { sessionID: rootId, ...properties } } });
  const until = async predicate => {
    for (let attempt = 0; attempt < 125; attempt++) {
      if (predicate()) return;
      await wait(24);
    }
    assert.fail(JSON.stringify(events()));
  };
  const chat = (model, parts) => {
    const output = { message: { model: { ...model } }, parts };
    return hooks["chat.message"]({ sessionID: rootId, model }, output).then(() => output);
  };
  const start = () => chat(gemma(selected), [{ type: "text", text: "Make value fixed." }]);
  const original = defer ? undefined : await start();
  const idle = () => event("session.idle");
  const next = async previousCount => {
    await until(() => prompts.length > previousCount);
    const request = prompts[previousCount];
    assert.equal(request.path.id, rootId);
    await chat(request.body.model, request.body.parts);
    return request;
  };
  return { root, hooks, statuses, prompts, aborts, completions, original, start, idle, next, until,
    event, write: value => writeFileSync(join(root, "value"), value + "\n") };
}

test("persistent goal starts on the lowest installed tier and repairs a reasoning-only stop", async t => {
  const f = await fixture(t);
  assert.equal(f.original.message.model.modelID, small);
  const startingParameters = { options: {} };
  await f.hooks["chat.params"]({ sessionID: rootId, model: { providerID: "ollama", id: small } }, startingParameters);
  assert.equal(startingParameters.options.reasoningEffort, "none");
  assert.ok(f.statuses().includes("thinking-off"));
  f.completions.push({
    info: { role: "assistant", finish: "tool-calls" },
    parts: [{ type: "tool", tool: "read", state: { status: "completed" } }],
  }, stoppedThinking);
  await f.idle();
  const retry = await f.next(0);
  assert.equal(retry.body.model.modelID, small);
  assert.match(retry.body.parts[0].text, /direct read\/edit\/check sequence/);
  const parameters = { options: {} };
  await f.hooks["chat.params"]({ sessionID: rootId, model: { providerID: "ollama", id: small } }, parameters);
  assert.ok(retry.body.variant === "no-thinking" ||
    parameters.options.reasoning_effort === "none" || parameters.options.reasoningEffort === "none");
  f.completions.length = 0;
  f.write("fixed");
  await f.idle();
  await f.until(() => f.statuses().includes("passed"));
});

test("persistent build repair retains the last buildable diff and preserves the existing user edit", async t => {
  const f = await fixture(t, { installed: [medium] });
  f.write("broken");
  await f.idle();
  const retry = await f.next(0);
  assert.match(retry.body.parts[0].text, /last buildable checkpoint/);
  assert.equal(readFileSync(join(f.root, "value"), "utf8"), "broken\n");
  assert.equal(readFileSync(join(f.root, "existing"), "utf8"), "user edit\n");
  f.write("fixed");
  await f.idle();
  await f.until(() => f.statuses().includes("passed"));
});

test("persistent goal escalates changed-but-failing candidates and stops a repeated highest-tier cycle", async t => {
  const f = await fixture(t);
  let tier = small;
  const attempts = [small];
  for (let index = 0; index < 15; index++) {
    f.write(tier === large ? ["one", "two"][index % 2] : "failing-" + index);
    await f.idle();
    await f.until(() => f.prompts.length > index || f.statuses().includes("deadlock"));
    if (f.statuses().includes("deadlock")) break;
    const retry = await f.next(index);
    const nextTier = retry.body.model.modelID;
    if (nextTier !== tier) {
      const parameters = { options: {} };
      await f.hooks["chat.params"]({ sessionID: rootId, model: { providerID: "ollama", id: nextTier } }, parameters);
      assert.equal(parameters.options.reasoningEffort, "none");
    }
    tier = nextTier;
    attempts.push(tier);
  }
  assert.deepEqual([...new Set(attempts)], [small, medium, large]);
  assert.ok(f.statuses().includes("deadlock"));
  assert.ok(!f.statuses().includes("passed"));
});

test("Stop prevents a queued retry and auto-switch off keeps the selected model", async t => {
  const f = await fixture(t, { auto: false });
  assert.equal(f.original.message.model.modelID, medium);
  await f.event("session.turn.close", { reason: "interrupted" });
  await f.idle();
  await f.until(() => f.statuses().includes("cancelled"));
  assert.equal(f.prompts.length, 0);
});

test("varying highest-tier failures do not end a goal by attempt count alone", async t => {
  const f = await fixture(t, { installed: [large], selected: large });
  for (let index = 0; index < 6; index++) {
    f.write("different-observed-failure-" + index);
    await f.idle();
    await f.next(index);
  }
  assert.ok(!f.statuses().includes("deadlock"));
  await f.event("session.turn.close", { reason: "interrupted" });
  await f.until(() => f.statuses().includes("cancelled"));
});

test("Kilo doom-loop permission remains interactive and informs the next repair", async t => {
  const f = await fixture(t);
  await f.event("permission.asked", { permission: "doom_loop" });
  assert.equal(f.prompts.length, 0);
  await f.idle();
  const retry = await f.next(0);
  assert.match(retry.body.parts[0].text, /direct read\/edit\/check sequence/);
  await f.event("session.turn.close", { reason: "interrupted" });
  await f.until(() => f.statuses().includes("cancelled"));
});

test("Stop cancels a running baseline check before model work starts", async t => {
  const f = await fixture(t, {
    defer: true,
    gate: ["sh", "-c", "touch sovereign-gate-started; exec sleep 30"],
  });
  const starting = f.start();
  await f.until(() => existsSync(join(f.root, "sovereign-gate-started")));
  await f.event("session.turn.close", { reason: "interrupted" });
  await starting;
  assert.ok(f.statuses().includes("cancelled"));
  assert.ok(!f.statuses().includes("baseline-passed"));
  assert.equal(f.prompts.length, 0);
});
