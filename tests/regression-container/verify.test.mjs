import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { SovereignVerify } from "../../src/plugins/verify.mjs";

const small = "gemma4:e4b-it-q4_K_M";
const medium = "gemma4:26b-a4b-it-qat";
const large = "gemma4:31b-it-qat";

for (const { start, fallback, passing, enabled = true, available = [small, medium, large] } of [
  { start: medium, fallback: [large], passing: large },
  { start: small, fallback: [medium], passing: medium },
  { start: small, fallback: [medium, large], passing: large },
  { start: small, fallback: [medium, large] },
  { start: small, fallback: [large], passing: large, available: [small, large] },
  { start: small, fallback: [], available: [small] },
  { start: small, fallback: [], enabled: false },
  { start: medium, fallback: [], enabled: false },
]) {
  test(`model escalation from ${start}, ${enabled ? passing ?? "unresolved" : "disabled"} (${available.length} installed)`, async t => {
    const root = mkdtempSync(join(tmpdir(), "sovereign-verify-"));
    const setting = join(root, "toggle");
    process.env.XDG_STATE_HOME = root;
    process.env.SOVEREIGN_AUTO_SWITCH_FILE = setting;
    process.env.SOVEREIGN_VERIFY = "1";
    const git = (...args) => execFileSync("git", args, { cwd: root, stdio: "ignore" });
    git("init");
    writeFileSync(join(root, ".gitignore"), "/sovereign-*\n/toggle\n");
    const value = join(root, "value");
    writeFileSync(value, "original\n");
    git("add", ".");
    git("-c", "user.name=Verifier test", "-c", "user.email=test@example.invalid", "commit", "-m", "Fixture");
    writeFileSync(setting, String(enabled));

    const prompts = [];
    const unloaded = [];
    t.mock.method(globalThis, "fetch", async (url, options) => {
      assert.equal(options.headers.Authorization, "Bearer fixture");
      assert.ok(new URL(url).pathname.startsWith("/proxy/api/"));
      if (new URL(url).pathname === "/proxy/api/tags") return {
        ok: true,
        json: async () => ({ models: available.map(name => ({ name })) }),
      };
      const body = JSON.parse(options.body);
      assert.equal(body.keep_alive, 0);
      unloaded.push(body.model);
      return { ok: true };
    });
    const model = { providerID: "ollama", modelID: start };
    const children = [];
    const hooks = await SovereignVerify({ directory: root, client: { session: {
      create: async ({ body }) => {
        const parentID = children.at(-1) ?? "parent";
        assert.equal(body.parentID, parentID);
        const id = `child-${children.length + 1}`;
        children.push(id);
        return { data: { id } };
      },
      promptAsync: async prompt => { prompts.push(prompt); },
    } } }, { escalation: true, ollamaURL: "http://fixture.local/proxy/v1", ollamaApiKey: "fixture", checks: { gate: ["sh", "-c", ":"], behavior: ["grep", "-qx", "fixed", "value"] } });
    t.after(async () => {
      await hooks.dispose();
      rmSync(root, { recursive: true, force: true });
    });

    const chat = (id, selected, parts) => hooks["chat.message"]({ sessionID: id, model: selected }, { parts });
    const idle = id => hooks.event({ event: { type: "session.idle", properties: { sessionID: id } } });
    const journal = join(root, "sovereign-verification.jsonl");
    const until = async predicate => {
      for (let attempt = 0; attempt < 100; attempt++) {
        if (predicate()) return;
        await wait(30);
      }
      assert.fail(readFileSync(journal, "utf8"));
    };

    await chat("parent", model, [{ type: "text", text: "Make value fixed." }]);
    writeFileSync(value, "incorrect\n");
    await idle("parent");
    await until(() => prompts.length === 1);
    assert.deepEqual(prompts[0].body.model, model);
    await chat("parent", model, prompts[0].body.parts);
    await idle("parent");
    let promptIndex = 1;
    for (const [index, expected] of fallback.entries()) {
      await until(() => prompts.length > promptIndex);
      const prompt = prompts[promptIndex++];
      const child = children[index];
      assert.equal(prompt.path.id, child);
      assert.equal(prompt.body.model.modelID, expected);
      assert.match(prompt.body.parts[0].text, /Make value fixed/);
      await chat(child, prompt.body.model, prompt.body.parts);
      if (expected === passing) writeFileSync(value, "fixed\n");
      await idle(child);
    }

    if (fallback.length === 0) {
      await until(() => readFileSync(journal, "utf8").includes("unresolved"));
      assert.equal(prompts.length, 1);
      assert.deepEqual(unloaded, []);
      return;
    }

    await until(() => unloaded.length === fallback.length + 1);
    assert.deepEqual(unloaded, [start, ...fallback]);
    assert.equal(prompts[promptIndex].path.id, "parent");
    assert.equal(prompts[promptIndex].body.noReply, true);
    assert.match(prompts[promptIndex].body.parts[0].text,
      passing ? /passed the approved checks/ : /finished without verified changes.*unresolved/);
    assert.equal(children.length, fallback.length);
  });
}
