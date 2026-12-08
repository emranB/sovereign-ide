const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const assert = require("node:assert/strict");
const { createServer } = require("node:http");
const { execFileSync } = require("node:child_process");
const { _electron } = require(process.env.SOVEREIGN_PLAYWRIGHT_PATH || "playwright");

if (!process.argv[2]) throw Error("Usage: node model-panel.cjs <Windows candidate directory>");
const candidate = path.resolve(process.argv[2]);
const root = fs.mkdtempSync(path.join(os.tmpdir(), "sovereign-model-panel-"));
const workspace = path.join(root, "workspace");
const profile = path.join(root, "profile");
fs.mkdirSync(workspace);
fs.writeFileSync(path.join(workspace, "hello.txt"), "test workspace\n");
execFileSync("git", ["init", "-q"], {cwd: workspace});
execFileSync("git", ["add", "--", "hello.txt"], {cwd: workspace});
execFileSync("git", ["-c", "user.name=Sovereign QA", "-c", "user.email=qa@example.invalid",
  "-c", "commit.gpgsign=false", "commit", "-qm", "Fixture"], {cwd: workspace});
const config = JSON.parse(fs.readFileSync(path.join(candidate, "resources", "app", "extensions", "sovereign-kilo", "sovereign.local.jsonc"), "utf8").replace(/^\uFEFF/, ""));
const tag = "gemma4:26b-a4b-it-qat";
const local = "gemma4:e4b-it-q4_K_M";
const qwen = "qwen3.5:4b";
const standard = "gemma4:26b-a4b-it-qat";
const heavy = "gemma4:31b-it-qat";
const verifier = "node verify-recovery.cjs";
let recoveryMode = false;
let alternateCalls = 0;
let installed = false; let added = false; const newTag = "fresh-local:1"; const cancelTag = "gemma4:31b-it-qat"; let cancelled = false;
let pulls = 0;
let reachable = true;
let remoteCalls = 0;
let releasePreview;
const routes = () => {
  const log = path.join(root, "kilo-data", "kilo", "log", "opencode.log");
  return fs.existsSync(log)
    ? [...fs.readFileSync(log, "utf8").matchAll(/message=stream providerID=(\S+) modelID=(\S+) [^\r\n]+mode=subagent/g)]
        .map(([, provider, model]) => provider + "/" + model)
    : [];
};
const server = createServer(async (req, res) => {
  if (req.url.startsWith("/second/")) {
    alternateCalls += Number(req.url.endsWith("/api/chat"));
    req.url = req.url.replace("/second/", "/ollama/");
  }
  if (req.url === "/ollama/api/tags") {
    if (!reachable) return res.writeHead(503).end();
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ models: [local, qwen, "gemma4:12b-it-qat", ...(recoveryMode ? [standard, heavy] : installed ? [tag] : []), ...(added ? [newTag] : [])].map(name => ({ name })) }));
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
  if (req.url === "/ollama/api/chat") {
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
    assert.equal(body.truncate, false);
    assert.equal(body.shift, false);
    const recoveryPrompt = recoveryMode && (body.tools ?? []).some(tool => tool.function?.name === "write") &&
      messages.some(message => message.role === "user" && JSON.stringify(message.content).includes("VERIFIED_RECOVERY_PARENT"));
    if (recoveryPrompt && process.env.SOVEREIGN_QA_INLINE_REVIEW !== "0") {
      assert(body.options?.num_predict > 2048, "The Ollama request retained the 2048-token ceiling");
    }
    const resultPath = path.join(workspace, "recovery.txt");
    const expected = model === heavy ? "pass" : model;
    const needsEdit = recoveryPrompt && (!fs.existsSync(resultPath) || fs.readFileSync(resultPath, "utf8") !== expected);
    const next = needsEdit ? {
      tool_calls: [{ index: 0, id: "write_" + model.replace(/[^a-z0-9]/gi, "_"), type: "function", function: {
        name: "write", arguments: { filePath: resultPath, content: expected },
      }}],
    } : recoveryPrompt ? { content: "Candidate ready." } : handoff
      ? { tool_calls: [{ index: 0, id: "call_handoff", type: "function", function: {
          name: "task", arguments: {
            description: "Confirm handoff model", prompt: "HANDOFF_CHILD", subagent_type: "general", escalate: true,
          },
        } }] }
      : { content: child ? "HANDOFF_CHILD_DONE" : complete ? "HANDOFF_PARENT_DONE" : "LOCAL_FIXTURE_DONE" };
    const message = { role: "assistant", content: "", ...next };
    const done = { model, done: true, done_reason: "stop", prompt_eval_count: 32, eval_count: 4 };
    if (body.stream) {
      res.writeHead(200, { "content-type": "application/x-ndjson" });
      res.end(JSON.stringify({ model, message }) + "\n" + JSON.stringify({ ...done, message: {} }) + "\n");
    } else {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ...done, message }));
    }
    return;
  }
  if (req.url === "/ollama/v1/models") {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ object: "list", data: [local, qwen, ...(installed ? [tag] : [])].map(id => ({ id, object: "model" })) }));
    return;
  }
  if (req.url === "/fixture/v1/chat/completions") {
    remoteCalls++;
    let raw = "";
    for await (const part of req) raw += part;
    const body = JSON.parse(raw);
    const id = "fixture";
    res.writeHead(200, { "content-type": "text/event-stream" });
    const chunk = (delta, finish_reason) => "data: " + JSON.stringify({
      id, object: "chat.completion.chunk", created: 1, model: "fixture-chat",
      choices: [{ index: 0, delta, finish_reason }],
    }) + "\n\n";
    const reasoning = body.messages.some(message => message.role === "user" &&
      JSON.stringify(message.content).includes("FOLLOW_REASONING_PROBE"));
    if (reasoning) {
      res.write(chunk({role: "assistant", reasoning_content: "Inspecting the workspace"}, null));
      await new Promise(resolve => { releasePreview = resolve; });
      res.end(chunk({reasoning_content: " before applying an edit."}, null) +
        chunk({content: "Reasoning fixture complete."}, null) + chunk({}, "stop") + "data: [DONE]\n\n");
      return;
    }
    const preview = body.tools?.some(tool => tool.function?.name === "edit") &&
      body.messages.some(message => message.role === "user" && JSON.stringify(message.content).includes("FOLLOW_PREVIEW_PROBE"));
    const answered = body.messages.some(message => message.role === "tool" && message.tool_call_id === "follow_preview_edit");
    if (preview && !answered) {
      const filePath = path.join(workspace, "hello.txt");
      const args = JSON.stringify({filePath, oldString: "test workspace", newString: "preview-complete"});
      const split = args.indexOf("preview-") + "preview-".length;
      res.write(chunk({role: "assistant", tool_calls: [{index: 0, id: "follow_preview_edit", type: "function",
        function: {name: "edit", arguments: args.slice(0, split)}}]}, null));
      await new Promise(resolve => { releasePreview = resolve; });
      res.end(chunk({tool_calls: [{index: 0, function: {arguments: args.slice(split)}}]}, null) +
        chunk({}, "tool_calls") + "data: [DONE]\n\n");
      return;
    }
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
    ["gemma4:12b-it-qat"]: config.provider.ollama.models["gemma4:12b-it-qat"],
    [qwen]: config.provider.ollama.models[qwen],
    [tag]: { name: "Fixture Local Model", tool_call: true }, [cancelTag]: { name: "Fixture Cancel Model" },
  };
  config.provider["fixture-remote"] = {
    npm: "@ai-sdk/openai-compatible", name: "Fixture Remote Provider",
    options: { baseURL: endpoint + "/fixture/v1", apiKey: "test-only" },
    models: { "fixture-chat": { name: "Fixture Remote Chat", tool_call: true } },
  };
  config.indexing.enabled = false;
  config.permission.task = "allow";
  config.permission.edit = "allow";
  config.permission.bash = { [verifier]: "allow" };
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
    const sidebar = page.locator('iframe.webview[src*="kilocode.kilo-code"]').first();
    await sidebar.waitFor({timeout: 65000});
    const sidebarName = await sidebar.getAttribute("name");
    assert(sidebarName);
    const chat = page.frameLocator(`iframe[name="${sidebarName}"]`).frameLocator("iframe#active-frame");
    await chat.getByRole("heading", { name: "Sovereign Agent", exact: true }).waitFor({ timeout: 65000 });
    await chat.getByText("Backend not connected", { exact: true }).waitFor({timeout: 65000});
    assert.equal(await chat.getByRole("button", {name: /^Select model/}).count(), 0);
    await chat.getByRole("button", { name: "Backend connections" }).click();
    const preview = await page.evaluate(() => ({
      x: 0, y: 0, width: innerWidth,
      height: Math.floor(document.querySelector(".part.panel")?.getBoundingClientRect().top || innerHeight * 0.65),
    }));
    if (preview.height > 100) await page.screenshot({path: path.join(root, "backend-connections.png"), clip: preview});
    await chat.getByRole("button", { name: /Connect to configured endpoint/ }).click();
    const trigger = chat.getByRole("button", { name: /Select model: Gemma 4 E4B/ });
    await trigger.click({ timeout: 45000 });
    assert.equal(await chat.getByRole("treeitem", { name: /Qwen/ }).count(), 0);
    assert.equal(await chat.getByRole("treeitem", { name: /Fixture Remote Chat/ }).count(), 0);
    assert.equal(await chat.getByRole("treeitem", {name: /Gemma 4 12B/}).count(), 0);
    const pull = chat.getByRole("button", { name: /Download Fixture Local Model/ });
    await pull.waitFor({ timeout: 18000 });
    const missing = chat.getByRole("treeitem", { name: /Fixture Local Model/ });
    assert.equal(await missing.getAttribute("aria-disabled"), "true");
    await page.screenshot({ path: path.join(root, "missing.png") });
    await pull.click();
    const cancel = chat.getByRole("button", { name: /Cancel download for Fixture Local Model/ });
    await cancel.getByText("50%").waitFor({ timeout: 10000 });
    await cancel.waitFor({ state: "hidden", timeout: 18000 });
    assert.equal(await missing.getAttribute("aria-disabled"), "true");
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
    const think = chat.getByRole("checkbox", {name: "Think Mode"});
    assert.equal(await think.isChecked(), false);
    await think.check();
    await think.and(chat.locator("fieldset:enabled input:checked")).waitFor({timeout: 5000});
    await chat.getByRole("combobox").press("Escape");
    await trigger.click();
    await think.and(chat.locator(":checked")).waitFor({timeout: 5000});
    await think.uncheck();
    await think.and(chat.locator("fieldset:enabled input:not(:checked)")).waitFor({timeout: 5000});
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

    recoveryMode = true;
    const verification = path.join(workspace, "sovereign.verify.json");
    fs.writeFileSync(verification, JSON.stringify({success:{test:verifier}}));
    fs.writeFileSync(path.join(workspace, "verify-recovery.cjs"),
      'if (require("node:fs").readFileSync("recovery.txt","utf8") !== "pass") { console.error("Result must equal pass"); process.exit(1); }');
    await chat.getByRole("combobox").press("Escape");
    const composer = chat.locator("textarea").last();
    await composer.fill("VERIFIED_RECOVERY_PARENT: Set recovery.txt to pass.");
    const log = path.join(root, "kilo-data", "kilo", "log", "opencode.log");
    const beforeRecovery = fs.existsSync(log) ? fs.statSync(log) : undefined;
    await composer.press("Enter");
    const deadline = Date.now() + 65000;
    let receipt = "";
    let recoverySession;
    while (Date.now() < deadline) {
      if (fs.existsSync(log)) {
        const current = fs.statSync(log);
        const offset = beforeRecovery && current.ino === beforeRecovery.ino && current.size >= beforeRecovery.size ? beforeRecovery.size : 0;
        receipt = fs.readFileSync(log).subarray(offset).toString("utf8");
        recoverySession = receipt.match(/message="sovereign workflow started" session.id=(\S+) model=gemma4:e4b-it-q4_K_M/)?.[1];
      }
      if (recoverySession && receipt.includes('message="sovereign verified" session.id=' + recoverySession + " model=gemma4:31b-it-qat") &&
          fs.existsSync(path.join(workspace, "recovery.txt"))) break;
      await page.waitForTimeout(250);
    }
    assert(recoverySession && receipt.includes('message="sovereign verified" session.id=' + recoverySession + " model=gemma4:31b-it-qat"));
    assert.match(receipt, /message="sovereign workflow started" session.id=\S+ model=gemma4:e4b-it-q4_K_M/);
    assert.match(receipt, /message="sovereign repair" session.id=\S+ action=handoff model=gemma4:26b-a4b-it-qat/);
    assert.match(receipt, /message="sovereign repair" session.id=\S+ action=handoff model=gemma4:31b-it-qat/);
    assert.match(receipt, /message="sovereign verified" session.id=\S+ model=gemma4:31b-it-qat/);
    assert.equal(fs.readFileSync(path.join(workspace, "recovery.txt"), "utf8"), "pass");
    await chat.getByText(/Model handoff.*e4b.*26b/i).waitFor({timeout: 10000});
    await chat.getByText(/Model handoff.*26b.*31b/i).waitFor({timeout: 10000});
    console.log("Normal Windows coding prompt verified through E4B, 26B, and 31B recovery");
    fs.unlinkSync(verification);
    recoveryMode = false;
    await trigger.click();
    await chat.getByRole("button", { name: "Add Ollama model" }).click();
    const tagInput = page.locator(".quick-input-widget").filter({visible:true}).locator("input").first();
    await tagInput.fill(newTag); await page.waitForTimeout(450);
    await tagInput.press("Enter"); await page.waitForTimeout(4500);
    if (!(await chat.locator(".model-selector-body").isVisible())) await trigger.click();
    await chat.getByRole("button", { name: "Qwen", exact: true }).click();
    const qwenPreset = chat.getByRole("treeitem", { name: /Qwen 3.5/ });
    await qwenPreset.waitFor();
    assert.equal(await qwenPreset.getAttribute("aria-disabled"), "true");
    assert.equal(await chat.getByRole("treeitem", { name: /Gemma/ }).count(), 0);
    await chat.getByRole("button", { name: "Custom", exact: true }).click();
    const base = chat.getByRole("combobox", {name: "Base model"});
    await base.selectOption("ollama/" + local);
    const add = chat.getByRole("button", {name: "Add escalation"});
    await add.click();
    const first = chat.getByRole("combobox", {name: "Escalation 1"});
    // Playwright's isDisabled follows the enclosing label to the enabled select.
    const duplicate = first.locator('option[value="ollama/' + local + '"]');
    assert(await duplicate.evaluate(option => option.matches(":disabled")));
    assert.equal(await base.inputValue(), "ollama/" + local);
    await first.selectOption("ollama/" + newTag);
    await add.click();
    const second = chat.getByRole("combobox", {name: "Escalation 2"});
    assert.equal(await add.count(), 0);
    await chat.getByRole("button", {name: "Remove escalation 2"}).click();
    await add.click();
    await second.selectOption("fixture-remote/fixture-chat");
    await chat.getByRole("button", { name: "Apply models" }).click();
    if (!(await chat.locator(".model-selector-body").isVisible())) {
      await chat.getByRole("button", { name: /^Select model/ }).click();
    }
    const searchNew = chat.locator(".model-selector-search");
    await searchNew.fill(newTag);
    await chat.getByRole("treeitem", { name: /fresh-local:1/ }).and(chat.locator('[aria-disabled="false"]')).waitFor({ timeout: 22000 });
    assert(added);
    console.log("Adding a previously unconfigured Ollama tag installs and lists it");
    await searchNew.fill("Gemma 4 E4B");
    await chat.getByRole("treeitem", { name: /Gemma 4 E4B/ }).click();
    if (!(await trigger.isVisible())) await chat.getByRole("button", { name: /Select: Gemma 4 E4B/ }).click();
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
    await chat.getByRole("button", {name: "Follow Agent", exact: true}).click();
    assert.equal(await chat.getByRole("button", {name: "Pin File", exact: true}).getAttribute("aria-pressed"), "true");
    await prompt.fill("FOLLOW_PREVIEW_PROBE Edit hello.txt with the native edit tool.");
    await prompt.press("Enter");
    const proposed = page.getByRole("tab", {name: /Proposed hello\.txt/});
    await proposed.waitFor({timeout: 30000});
    await page.locator(".view-line").filter({hasText: "preview-"}).first().waitFor({timeout: 10000});
    assert.equal(fs.readFileSync(path.join(workspace, "hello.txt"), "utf8"), "test workspace\n");
    await page.screenshot({path: path.join(root, "follow-streaming.png")});
    releasePreview();
    await proposed.waitFor({state: "hidden", timeout: 30000});
    await page.getByRole("tab", {name: /^hello\.txt/}).waitFor({timeout: 20000});
    assert.equal(fs.readFileSync(path.join(workspace, "hello.txt"), "utf8"), "preview-complete\n");
    console.log("Follow Agent streamed a read-only preview and opened the accepted file");
    if (process.env.SOVEREIGN_QA_INLINE_REVIEW !== "0") {
      const removed = page.locator(".monaco-editor .sovereign-review-deletion").filter({hasText: "test workspace"});
      const added = page.locator(".monaco-editor .sovereign-review-addition");
      const keep = page.locator(".monaco-editor .sovereign-inline-review-actions button").filter({hasText: /^Keep All$/});
      await removed.waitFor({timeout: 20000});
      await added.waitFor({timeout: 10000});
      await page.screenshot({path: path.join(root, "follow-inline-editor.png")});
      await keep.click();
      await removed.waitFor({state: "hidden", timeout: 10000});
      await added.waitFor({state: "hidden", timeout: 10000});
      assert.equal(fs.readFileSync(path.join(workspace, "hello.txt"), "utf8"), "preview-complete\n");
      console.log("The source editor showed inline changes and Keep All cleared them");
    } else {
      let review;
      const reviewDeadline = Date.now() + 20000;
      while (!review && Date.now() < reviewDeadline) {
        for (const frame of page.frames()) {
          if (await frame.getByRole("region", {name: "Review agent changes"}).isVisible().catch(() => false)) {
            review = frame;
            break;
          }
        }
        if (!review) await page.waitForTimeout(100);
      }
      assert(review, "Follow Agent did not open the edit review.");
      await page.screenshot({path: path.join(root, "follow-edit-review.png")});
      await review.locator('[data-kind="deletion"]').getByText("test workspace", {exact: true}).waitFor();
      await review.locator('[data-kind="addition"]').getByText("preview-complete", {exact: true}).waitFor();
      await review.getByRole("button", {name: "Keep All", exact: true}).click();
      await review.getByText("Review complete", {exact: true}).waitFor();
      console.log("Follow Agent opened the turn diff and Keep All cleared the pending review");
    }
    await prompt.fill("FOLLOW_REASONING_PROBE Show the fixture response.");
    await prompt.press("Enter");
    await chat.getByText("Inspecting the workspace", {exact: true}).waitFor({timeout: 10000});
    releasePreview();
    await chat.getByText("Reasoning fixture complete.", {exact: true}).waitFor({timeout: 10000});
    console.log("Follow Agent displayed provider-supplied reasoning before the reply ended");
    const backend = chat.getByRole("button", { name: "Backend connections" });
    await backend.click();
    await chat.getByRole("button", { name: /127\.0\.0\.1.*Disconnect/ }).click();
    await chat.getByText("Backend not connected", { exact: true }).waitFor();
    assert.equal(await chat.getByRole("button", {name: /^Select model/}).count(), 0);
    reachable = false;
    const retry = chat.getByRole("button", { name: /127\.0\.0\.1.*Connect$/ });
    if (!(await retry.isVisible())) await backend.click();
    await retry.click();
    await chat.getByText("Ollama could not be reached. Check the address and retry.").waitFor();
    assert.equal(await chat.getByRole("button", {name: /^Select model/}).count(), 0);
    reachable = true;
    await retry.click();
    await selected.waitFor();
    console.log("Disconnect, failed connection and retry verified without exposing a stale model list");
    await backend.click();
    const panel = chat.getByRole("region", {name: "Backend connections"});
    const secondEndpoint = endpoint + "/second";
    await panel.getByRole("textbox", {name: "Add endpoint"}).fill(secondEndpoint);
    await panel.getByRole("button", {name: "Connect", exact: true}).click();
    await backend.getByText(secondEndpoint, {exact: true}).waitFor({timeout: 25000});
    await chat.getByRole("button", {name: /^Select model/}).click();
    await chat.getByRole("button", {name: "Gemma", exact: true}).click();
    await trigger.waitFor();
    await chat.getByRole("combobox").press("Escape");
    await send("Reply using the newly connected local backend.", "LOCAL_FIXTURE_DONE");
    assert(alternateCalls > 0, "Model request did not go to the newly selected endpoint.");
    await backend.click();
    await panel.getByRole("button", {name: /\/second Disconnect$/}).click();
    await panel.getByRole("button", {name: /\/second Connect$/}).waitFor();
    await panel.getByRole("button", {name: /\/ollama Connect$/}).waitFor();
    console.log("Added an endpoint, used it for inference, and retained both addresses");
  } catch (error) {
    await page.screenshot({ path: path.join(root, "failure.png") }).catch(() => {});
    throw error;
  } finally {
    releasePreview?.();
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
