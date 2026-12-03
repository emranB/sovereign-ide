const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const assert = require("node:assert/strict");
const { createServer } = require("node:http");
const { _electron } = require(process.env.SOVEREIGN_PLAYWRIGHT_PATH || "playwright");

if (!process.argv[2]) throw Error("Usage: node model-panel.cjs <Windows candidate directory>");
const candidate = path.resolve(process.argv[2]);
const root = fs.mkdtempSync(path.join(os.tmpdir(), "sovereign-model-panel-"));
const workspace = path.join(root, "workspace");
const profile = path.join(root, "profile");
fs.mkdirSync(workspace);
fs.writeFileSync(path.join(workspace, "hello.txt"), "test workspace\n");
const config = JSON.parse(fs.readFileSync(path.join(candidate, "resources", "app", "extensions", "sovereign-kilo", "sovereign.local.jsonc"), "utf8").replace(/^\uFEFF/, ""));
const tag = "gemma4:fixture-99b";
const local = "gemma4:26b-a4b-it-qat";
const qwen = "qwen3.5:4b";
let installed = false; let added = false; const newTag = "fresh-local:1"; const cancelTag = "gemma4:cancelled-1b"; let cancelled = false;
let pulls = 0;
let reachable = true;
let remoteCalls = 0;
const routes = () => {
  const log = path.join(root, "kilo-data", "kilo", "log", "opencode.log");
  return fs.existsSync(log)
    ? [...fs.readFileSync(log, "utf8").matchAll(/message=stream providerID=(\S+) modelID=(\S+) [^\r\n]+mode=subagent/g)]
        .map(([, provider, model]) => provider + "/" + model)
    : [];
};
const server = createServer(async (req, res) => {
  if (req.url === "/ollama/api/tags") {
    if (!reachable) return res.writeHead(503).end();
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ models: [local, qwen, ...(installed ? [tag] : []), ...(added ? [newTag] : [])].map(name => ({ name })) }));
    return;
  }
  if (req.url === "/ollama/api/pull") {
    let raw = "";
    for await (const part of req) raw += part;
    const requested = JSON.parse(raw).model; assert([tag, newTag, cancelTag].includes(requested));
    pulls++;
    res.writeHead(200, { "content-type": "application/x-ndjson" });
    res.write('{"status":"pulling layer","completed":50,"total":100}\n');
    if (requested === cancelTag) {
      res.on("close", () => { cancelled = true; });
      return;
    }
    setTimeout(() => {
      if (requested === tag) installed = true; else added = true;
      res.end('{"status":"success"}\n');
    }, 1800);
    return;
  }
  if (req.url === "/ollama/v1/chat/completions") {
    let raw = "";
    for await (const part of req) raw += part;
    const body = JSON.parse(raw);
    const model = body.model;
    const messages = body.messages ?? [];
    const latest = messages.findLastIndex(message => message.role === "user");
    const child = JSON.stringify(messages[latest]?.content ?? "").includes("HANDOFF_CHILD");
    const complete = messages.slice(latest + 1).some(message => message.role === "tool");
    const task = (body.tools ?? []).some(tool => tool.function?.name === "task");
    const handoff = !child && !complete && task && messages.some(message =>
      message.role === "user" && JSON.stringify(message.content).includes("HANDOFF_PARENT"),
    );
    res.writeHead(200, { "content-type": "text/event-stream" });
    const chunk = (delta, reason) => "data: " + JSON.stringify({
      id: "local-fixture", object: "chat.completion.chunk", created: 1, model,
      choices: [{ index: 0, delta, finish_reason: reason }],
    }) + "\n\n";
    const next = handoff
      ? { tool_calls: [{ index: 0, id: "call_handoff", type: "function", function: {
          name: "task", arguments: JSON.stringify({
            description: "Confirm handoff model", prompt: "HANDOFF_CHILD", subagent_type: "general", escalate: true,
          }),
        } }] }
      : { content: child ? "HANDOFF_CHILD_DONE" : complete ? "HANDOFF_PARENT_DONE" : "LOCAL_FIXTURE_DONE" };
    res.end(chunk({ role: "assistant" }, null) + chunk(next, null) + chunk({}, handoff ? "tool_calls" : "stop") + "data: [DONE]\n\n");
    return;
  }
  if (req.url === "/ollama/v1/models") {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ object: "list", data: [local, qwen, ...(installed ? [tag] : [])].map(id => ({ id, object: "model" })) }));
    return;
  }
  if (req.url === "/fixture/v1/chat/completions") {
    remoteCalls++;
    const id = "fixture";
    res.writeHead(200, { "content-type": "text/event-stream" });
    const chunk = (delta, finish_reason) => "data: " + JSON.stringify({
      id, object: "chat.completion.chunk", created: 1, model: "fixture-chat",
      choices: [{ index: 0, delta, finish_reason }],
    }) + "\n\n";
    res.end(chunk({ role: "assistant", content: "Remote provider fixture responded." }, null) + chunk({}, "stop") + "data: [DONE]\n\n");
    return;
  }
  res.writeHead(404).end();
});

(async () => {
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const endpoint = "http://127.0.0.1:" + server.address().port;
  config.provider.ollama.options.baseURL = endpoint + "/ollama/v1";
  config.provider.ollama.models = {
    [local]: config.provider.ollama.models[local],
    [qwen]: config.provider.ollama.models[qwen],
    [tag]: { name: "Fixture Local Model", tool_call: true }, [cancelTag]: { name: "Fixture Cancel Model" },
  };
  config.provider["fixture-remote"] = {
    npm: "@ai-sdk/openai-compatible", name: "Fixture Remote Provider",
    options: { baseURL: endpoint + "/fixture/v1", apiKey: "test-only" },
    models: { "fixture-chat": { name: "Fixture Remote Chat" } },
  };
  config.indexing.enabled = false;
  config.permission.task = "allow";
  const configPath = path.join(root, "kilo.json");
  fs.writeFileSync(configPath, JSON.stringify(config));
  const app = await _electron.launch({
    env: { ...process.env, KILO_CONFIG: configPath, SOVEREIGN_BACKEND_LABEL: "Ubuntu Ollama", KILO_DISABLE_MODELS_FETCH: "1", XDG_CONFIG_HOME: path.join(root, "kilo-config"), XDG_DATA_HOME: path.join(root, "kilo-data"), KILO_CONFIG_CONTENT: "{}" },
    executablePath: path.join(candidate, "Sovereign IDE.exe"),
    args: ["--user-data-dir=" + profile, "--extensions-dir=" + profile + "/extensions", "--disable-workspace-trust", "--skip-welcome", "--skip-release-notes", workspace],
    timeout: 60000,
  });
  const page = await app.firstWindow();
  try {
    const chat = page.frameLocator('iframe.webview[src*="kilocode.kilo-code"]').frameLocator("iframe#active-frame");
    await chat.getByRole("heading", { name: "Sovereign Agent", exact: true }).waitFor({ timeout: 65000 });
    await chat.getByText("Backend not connected", { exact: true }).waitFor({timeout: 65000});
    assert.equal(await chat.getByRole("button", {name: /^Select model/}).count(), 0);
    await chat.getByRole("button", { name: "Backend connections" }).click();
    const preview = await page.evaluate(() => ({
      x: 0, y: 0, width: innerWidth,
      height: Math.floor(document.querySelector(".part.panel")?.getBoundingClientRect().top || innerHeight * 0.65),
    }));
    if (preview.height > 100) await page.screenshot({path: path.join(root, "backend-connections.png"), clip: preview});
    await chat.getByRole("button", { name: /Ubuntu Ollama Connect/ }).click();
    const trigger = chat.getByRole("button", { name: /Select model: Gemma 4 26B/ });
    await trigger.click({ timeout: 45000 });
    assert.equal(await chat.getByRole("treeitem", { name: /Qwen/ }).count(), 0);
    assert.equal(await chat.getByRole("treeitem", { name: /Fixture Remote Chat/ }).count(), 0);
    const pull = chat.getByRole("button", { name: /Download Fixture Local Model/ });
    await pull.waitFor({ timeout: 18000 });
    const missing = chat.getByRole("treeitem", { name: /Fixture Local Model/ });
    assert.equal(await missing.getAttribute("aria-disabled"), "true");
    await page.screenshot({ path: path.join(root, "missing.png") });
    await pull.click();
    const cancel = chat.getByRole("button", { name: /Cancel download for Fixture Local Model/ });
    await cancel.getByText("50%").waitFor({ timeout: 10000 });
    await cancel.waitFor({ state: "hidden", timeout: 18000 });
    await missing.and(chat.locator('[aria-disabled="false"]')).waitFor({ timeout: 18000 });
    assert.equal(await missing.getAttribute("aria-disabled"), "false");
    assert.equal(pulls, 1);
    const cancelPull = chat.getByRole("button", { name: /Download Fixture Cancel Model/ });
    await cancelPull.click();
    const cancelActive = chat.getByRole("button", { name: /Cancel download for Fixture Cancel Model/ });
    await cancelActive.getByText("50%").waitFor({ timeout: 10000 });
    await cancelActive.click();
    await cancelPull.waitFor({ timeout: 10000 });
    assert(cancelled, "Cancel should close the Ollama download stream.");
    console.log("Download progress and installed selection verified");
    await chat.getByRole("button", { name: "Manage providers", exact: true }).waitFor();
    await page.screenshot({ path: path.join(root, "installed.png") });
    const auto = chat.getByRole("checkbox", { name: "Auto escalation" });
    assert.equal(await auto.isChecked(), true);
    const send = async (value, rest) => {
      const before = routes().length;
      const prompt = chat.locator("textarea").last();
      await prompt.fill(value);
      await prompt.press("Enter");
      await chat.getByText(rest, { exact: true }).last().waitFor({ timeout: 40000 });
      for (let retry = 0; routes().length === before && retry < 60; retry++) await page.waitForTimeout(250);
      assert.equal(routes().length, before + 1);
    };
    await chat.getByRole("combobox").press("Escape");
    await send("HANDOFF_PARENT test with auto on", "HANDOFF_PARENT_DONE");
    assert.equal(routes().at(-1), "ollama/" + tag, "The strongest installed Gemma received the task.");
    await trigger.click();
    await auto.uncheck();
    await auto.waitFor();
    await chat.getByRole("combobox").press("Escape");
    await send("HANDOFF_PARENT test with auto off", "HANDOFF_PARENT_DONE");
    assert.equal(routes().at(-1), "ollama/" + local, "The child inherited the active Gemma with auto escalation off.");
    console.log("Real agent routing verified strongest approved model and same-model handoff");
    await trigger.click();
    await auto.check();
    assert.equal(await chat.getByText("Kilo Gateway", { exact: true }).count(), 0);
    await chat.getByRole("button", { name: "Add Ollama model" }).click();
    const tagInput = page.locator(".quick-input-widget").filter({visible:true}).locator("input").first();
    await tagInput.fill(newTag); await page.waitForTimeout(450);
    await tagInput.press("Enter"); await page.waitForTimeout(4500);
    if (!(await chat.locator(".model-selector-body").isVisible())) await trigger.click();
    await chat.getByRole("button", { name: "Qwen", exact: true }).click();
    await chat.getByRole("treeitem", { name: /Qwen 3.5/ }).waitFor();
    assert.equal(await chat.getByRole("treeitem", { name: /Gemma/ }).count(), 0);
    await chat.getByRole("button", { name: "Custom", exact: true }).click();
    await chat.getByText(/Choose models/).click();
    await chat.getByRole("checkbox", { name: /fresh-local:1/ }).check();
    await chat.getByRole("checkbox", { name: /Gemma 4 26B/ }).check();
    await chat.getByRole("checkbox", { name: /Fixture Remote Chat/ }).check();
    await chat.getByRole("combobox", { name: "Strongest model" }).selectOption("fixture-remote/fixture-chat");
    await chat.getByRole("button", { name: "Apply models" }).click();
    if (!(await chat.locator(".model-selector-body").isVisible())) {
      await chat.getByRole("button", { name: /^Select model/ }).click();
    }
    const options = chat.getByText(/Choose models/);
    if (await options.evaluate(node => node.parentElement.open)) await options.click();
    const searchNew = chat.locator(".model-selector-search");
    await searchNew.fill(newTag);
    await chat.getByRole("treeitem", { name: /fresh-local:1/ }).and(chat.locator('[aria-disabled="false"]')).waitFor({ timeout: 22000 });
    assert(added);
    console.log("Adding a previously unconfigured Ollama tag installs and lists it");
    await searchNew.fill("Gemma 4 26B");
    await chat.getByRole("treeitem", { name: /Gemma 4 26B/ }).click();
    if (!(await trigger.isVisible())) await chat.getByRole("button", { name: /Select: Gemma 4 26B/ }).click();
    if (await chat.locator(".model-selector-body").isVisible()) await searchNew.press("Escape");
    await send("HANDOFF_PARENT custom suite", "HANDOFF_PARENT_DONE");
    assert.equal(routes().at(-1), "fixture-remote/fixture-chat");
    console.log("Custom used its explicitly designated remote handoff model");
    await trigger.click();
    const search = chat.locator(".model-selector-search");
    await search.fill("Fixture Remote Chat");
    await chat.getByRole("treeitem", { name: /Fixture Remote Chat/ }).click({ timeout: 12000 });
    const selected = chat.getByRole("button", { name: /Select model: Fixture Remote Chat/ });
    if (!(await selected.isVisible())) await chat.getByRole("button", { name: /Select: Fixture Remote Chat/ }).click();
    const prompt = chat.locator("textarea").last();
    await prompt.fill("Reply with the fixture response.");
    await prompt.press("Enter");
    await chat.getByText("Remote provider fixture responded.", { exact: true }).waitFor({ timeout: 40000 });
    assert(remoteCalls > 0);
    console.log("Remote OpenAI-compatible model responded in Windows chat");
    const backend = chat.getByRole("button", { name: "Backend connections" });
    await backend.click();
    await chat.getByRole("button", { name: /Ubuntu Ollama Disconnect/ }).click();
    await chat.getByText("Backend not connected", { exact: true }).waitFor();
    assert.equal(await chat.getByRole("button", {name: /^Select model/}).count(), 0);
    reachable = false;
    const retry = chat.getByRole("button", { name: /Ubuntu Ollama Connect/ });
    if (!(await retry.isVisible())) await backend.click();
    await retry.click();
    await chat.getByText("Ollama could not be reached. Check the server and retry.").waitFor();
    assert.equal(await chat.getByRole("button", {name: /^Select model/}).count(), 0);
    reachable = true;
    await retry.click();
    await selected.waitFor();
    console.log("Disconnect, failed connection and retry verified without exposing a stale model list");
  } catch (error) {
    await page.screenshot({ path: path.join(root, "failure.png") }).catch(() => {});
    throw error;
  } finally {
    console.log("Evidence:", root);
    await app.close();
    server.closeAllConnections();
    server.close();
  }
})().catch(error => {
  console.error(error);
  server.closeAllConnections();
  server.close();
  process.exitCode = 1;
});
