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
const tag = "sovereign-fixture:1";
const local = "gemma4:26b-a4b-it-qat";
let installed = false; let added = false; const newTag = "fresh-local:1"; const cancelTag = "cancelled-local:1"; let cancelled = false;
let pulls = 0;
let remoteCalls = 0;
const server = createServer(async (req, res) => {
  if (req.url === "/ollama/api/tags") {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ models: [local, ...(installed ? [tag] : []), ...(added ? [newTag] : [])].map(name => ({ name })) }));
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
    [tag]: { name: "Fixture Local Model" }, [cancelTag]: { name: "Fixture Cancel Model" },
  };
  config.provider["fixture-remote"] = {
    npm: "@ai-sdk/openai-compatible", name: "Fixture Remote Provider",
    options: { baseURL: endpoint + "/fixture/v1", apiKey: "test-only" },
    models: { "fixture-chat": { name: "Fixture Remote Chat" } },
  };
  config.indexing.enabled = false;
  const configPath = path.join(root, "kilo.json");
  fs.writeFileSync(configPath, JSON.stringify(config));
  const app = await _electron.launch({
    env: { ...process.env, KILO_CONFIG: configPath, KILO_DISABLE_MODELS_FETCH: "1", XDG_CONFIG_HOME: path.join(root, "kilo-config"), XDG_DATA_HOME: path.join(root, "kilo-data"), KILO_CONFIG_CONTENT: "{}" },
    executablePath: path.join(candidate, "Sovereign IDE.exe"),
    args: ["--user-data-dir=" + profile, "--extensions-dir=" + profile + "/extensions", "--disable-workspace-trust", "--skip-welcome", "--skip-release-notes", workspace],
    timeout: 60000,
  });
  const page = await app.firstWindow();
  try {
    const chat = page.frameLocator('iframe.webview[src*="kilocode.kilo-code"]').frameLocator("iframe#active-frame");
    await chat.getByRole("heading", { name: "Sovereign Agent", exact: true }).waitFor({ timeout: 65000 });
    const trigger = chat.getByRole("button", { name: /Select model: Gemma 4 26B/ });
    await trigger.click({ timeout: 45000 });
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
    assert.equal(await chat.getByText("Kilo Gateway", { exact: true }).count(), 0);
    await chat.getByRole("button", { name: "Add Ollama model" }).click();
    const tagInput = page.locator(".quick-input-widget").filter({visible:true}).locator("input").first();
    await tagInput.fill(newTag); await page.waitForTimeout(450);
    await tagInput.press("Enter"); await page.waitForTimeout(4500);
    if (!(await chat.locator(".model-selector-body").isVisible())) await trigger.click();
    const searchNew = chat.locator(".model-selector-body input").first();
    await searchNew.fill(newTag);
    await chat.getByRole("treeitem", { name: /fresh-local:1/ }).and(chat.locator('[aria-disabled="false"]')).waitFor({ timeout: 22000 });
    assert(added);
    console.log("Adding a previously unconfigured Ollama tag installs and lists it");
    const search = chat.locator(".model-selector-body input").first();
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
