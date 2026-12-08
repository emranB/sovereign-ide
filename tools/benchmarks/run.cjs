const assert = require("node:assert/strict");
const fs = require("node:fs");
const { performance } = require("node:perf_hooks");
const { DatabaseSync } = require("node:sqlite");
const { createServer } = require("node:http");
const { spawnSync } = require("node:child_process");
const { join, resolve } = require("node:path");
const { _electron } = require(process.env.SOVEREIGN_PLAYWRIGHT_PATH || "playwright");

const candidate = resolve(process.argv[2] || "");
const endpoint = process.env.SOVEREIGN_OLLAMA_ENDPOINT || "http://127.0.0.1:11435";
const requested = process.argv.slice(3);
const families = requested.length ? requested : ["gemma", "qwen"];
const tests = resolve(__dirname, "../../tests");
const outputRoot = resolve(process.env.SOVEREIGN_BENCH_OUTPUT || join(tests, "benchmarks"));
fs.mkdirSync(outputRoot, {recursive: true});
const root = fs.mkdtempSync(join(outputRoot, ".runs-"));
const resultFile = join(root, "results.jsonl");
const allowed = {
  test1: ["server.mjs", "public/app.js", "public/index.html", "public/style.css"],
  test2: ["monitor.c"],
  test3: ["migrate.py"],
};
const cases = process.env.SOVEREIGN_BENCH_CASES?.split(",") ?? Object.keys(allowed);
const local = {
  gemma: { primary: "gemma4:e4b-it-q4_K_M", models: ["gemma4:e4b-it-q4_K_M", "gemma4:26b-a4b-it-qat", "gemma4:31b-it-qat"], embedding: "embeddinggemma-2:270m" },
  qwen: { primary: "qwen3.5:4b", models: ["qwen3.5:4b"], embedding: "qwen3-embedding:0.6b" },
};

function toolchain() {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !/^GIT_CONFIG_(?:COUNT|PARAMETERS|KEY_\d+|VALUE_\d+)$/i.test(key)
  ));
  if (process.platform !== "win32" || !cases.includes("test2")) return env;
  const finder = join(process.env["ProgramFiles(x86)"], "Microsoft Visual Studio/Installer/vswhere.exe");
  const query = spawnSync(finder, ["-latest", "-requires", "Microsoft.VisualStudio.Component.VC.Tools.x86.x64", "-property", "installationPath"], {encoding: "utf8"});
  const installation = query.stdout?.trim();
  if (!installation) throw Error("Install Visual Studio C++ build tools to reproduce firmware runs.");
  const activation = join(installation, "Common7/Tools/VsDevCmd.bat");
  const shell = spawnSync("cmd.exe", ["/d", "/c", 'call "' + activation + '" -no_logo -arch=x64 && set'], {
    encoding: "utf8", windowsVerbatimArguments: true, env,
  });
  if (shell.status !== 0) throw Error("Visual Studio Developer environment failed: " + shell.stderr);
  for (const line of shell.stdout.split(/\r?\n/)) {
    const at = line.indexOf("=");
    if (at > 0) {
      const key = line.slice(0, at);
      if (/^GIT_CONFIG_(?:COUNT|PARAMETERS|KEY_\d+|VALUE_\d+)$/i.test(key)) continue;
      const prior = Object.keys(env).find(name => name.toUpperCase() === key.toUpperCase());
      if (prior && prior !== key) delete env[prior];
      env[key] = line.slice(at + 1);
    }
  }
  return env;
}

async function gateway() {
  const traffic = [];
  const active = new Set();
  const embeddings = [];
  let activity = performance.now();
  const server = createServer(async (request, response) => {
    let url;
    const controller = new AbortController();
    response.once("close", () => { if (!response.writableFinished) controller.abort(); });
    try {
      url = new URL(request.url, endpoint);
      assert.equal(url.origin, new URL(endpoint).origin);
      const headers = {};
      let body;
      if (request.method === "POST") {
        const chunks = [];
        for await (const chunk of request) chunks.push(chunk);
        body = Buffer.concat(chunks);
        headers["Content-Type"] = request.headers["content-type"] || "application/json";
      }
      if (request.method === "POST" && url.pathname === "/api/embed") {
        const input = JSON.parse(body);
        embeddings.push({model: input.model, numGpu: input.options?.num_gpu});
      }
      const native = url.pathname === "/api/chat";
      const measured = request.method === "POST" && (native || url.pathname === "/v1/chat/completions");
      const record = { start: performance.now() };
      if (measured) {
        const input = JSON.parse(body);
        record.model = input.model;
        const isolated = native && input.format?.properties?.files?.type === "array" &&
          !input.tools?.length && input.messages?.at(-1)?.content?.includes('"allowedPaths"');
        record.route = isolated ? "isolated-worker" : "kilo";
        if (!native) {
          input.stream_options = { include_usage: true };
          body = JSON.stringify(input);
        }
        active.add(record);
        activity = record.start;
      }
      try {
        const upstream = await fetch(url, {method: request.method, headers, body, signal: controller.signal});
        response.writeHead(upstream.status, { "Content-Type": upstream.headers.get("content-type") || "application/json" });
        const decoder = new TextDecoder();
        let pending = "";
        for await (const chunk of upstream.body) {
          response.write(chunk);
          if (!measured) continue;
          activity = performance.now();
          pending += decoder.decode(chunk, {stream: true});
          const lines = pending.split("\n");
          pending = lines.pop();
          for (const line of lines) {
            const value = line.trim();
            if (native) {
              if (!value.startsWith("{")) continue;
              const frame = JSON.parse(value);
              if (frame.message?.content || frame.message?.thinking) record.first ??= activity;
              if (frame.done && Number.isFinite(frame.eval_count)) {
                record.usage = {prompt_tokens: frame.prompt_eval_count, completion_tokens: frame.eval_count};
                record.evalSeconds = frame.eval_duration / 1e9;
              }
              continue;
            }
            if (!value.startsWith("data: {")) continue;
            const frame = JSON.parse(value.slice(6));
            if (frame.usage) record.usage = frame.usage;
            const delta = frame.choices?.[0]?.delta;
            if (delta?.content || delta?.reasoning_content || delta?.tool_calls?.length) {
              record.first ??= activity;
            }
          }
        }
        response.end();
        record.httpStatus = upstream.status;
      } finally {
        if (measured) {
          active.delete(record);
          record.end = performance.now();
          record.finishedAt = new Date().toISOString();
          traffic.push(record);
        }
      }
    } catch (error) {
      if (!response.headersSent) response.writeHead(502, {"Content-Type": "application/json"});
      response.end(JSON.stringify({error: String(error)}));
    }
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  return {
    url: "http://127.0.0.1:" + server.address().port,
    traffic, active, embeddings, activity: () => activity,
    close: () => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); },
  };
}

function terminalError(database, log) {
  const primary = log.split(/\r?\n/).find(line => line.includes("agent=code mode=primary") && line.includes("message=stream"));
  const session = primary?.match(/session\.id=(\S+)/)?.[1];
  if (!session || !fs.existsSync(database)) return;
  const db = new DatabaseSync(database, { readOnly: true });
  try {
    const rows = db.prepare("SELECT data FROM message WHERE session_id = ? ORDER BY time_created DESC LIMIT 4").all(session);
    for (const row of rows) {
      const message = JSON.parse(row.data);
      if (message.role === "user") break;
      if (message.error) return message.error.name;
    }
  } finally { db.close(); }
}

function parallelReceipts(database, session) {
  if (!session || !fs.existsSync(database)) return [];
  const db = new DatabaseSync(database, {readOnly: true});
  try {
    return db.prepare("SELECT data FROM part WHERE session_id = ? ORDER BY time_created").all(session)
      .map(row => JSON.parse(row.data).state)
      .filter(state => state?.input?.action === "verify_parallel" ||
        (state?.input?.action === "verify_project" && state.metadata?.parallel))
      .map(state => state.metadata?.parallel ?? {status: state.status, error: state.error});
  } finally {
    db.close();
  }
}

function metrics(traffic) {
  const totals = {};
  for (const request of traffic) {
    const row = totals[request.model] ??= {requests: 0, measured: 0, input: 0, output: 0, firstTokenSeconds: 0};
    row.requests++;
    if (request.route === "isolated-worker") row.workerRequests = (row.workerRequests || 0) + 1;
    if (!request.usage) continue;
    row.measured++;
    row.input += request.usage.prompt_tokens || 0;
    row.output += request.usage.completion_tokens || 0;
    if (request.evalSeconds > 0) {
      row.nativeOutput = (row.nativeOutput || 0) + request.usage.completion_tokens;
      row.nativeEvalSeconds = (row.nativeEvalSeconds || 0) + request.evalSeconds;
    }
    if (request.first !== undefined) row.firstTokenSeconds += (request.first - request.start) / 1000;
  }
  return totals;
}

function run(command, args, cwd, env, log) {
  const result = spawnSync(command, args, {cwd, env, encoding: "utf8", timeout: 70000, windowsHide: true});
  if (log) fs.writeFileSync(log, [result.stdout, result.stderr, result.error?.message].filter(Boolean).join("\n"));
  if (!log && result.status !== 0) throw Error(result.error?.message ?? result.stderr);
  return result;
}

async function attempt(family, test, env) {
  const {bavail, bsize} = fs.statfsSync(root);
  if (bavail * bsize < 512 * 1024 * 1024) {
    throw Error("At least 512 MiB of disk space is needed for a fresh editor profile and checkpoint database in " + root);
  }
  const folder = join(root, family + "-" + test);
  const workspace = join(folder, "workspace");
  const profile = join(folder, "profile");
  fs.mkdirSync(folder);
  fs.cpSync(join(tests, "test_" + test.slice(4), "starter"), workspace, {recursive: true});
  run("git", ["init", "-q"], workspace, env);
  run("git", ["add", "."], workspace, env);
  run("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "Starter"], workspace, env);
  const ext = join(candidate, "resources", "app", "extensions", "sovereign-kilo");
  const config = JSON.parse(fs.readFileSync(join(ext, "sovereign.local.jsonc"), "utf8").replace(/^\uFEFF/, ""));
  assert.equal(config.indexing.enabled, true, "Use the production package with local indexing enabled.");
  const bridge = await gateway();
  config.provider.ollama.options.baseURL = bridge.url + "/v1";
  config.indexing.ollama.baseUrl = bridge.url;
  config.immutable_inputs = Object.fromEntries(run("git", ["ls-files", "-z"], workspace, env).stdout.split("\0")
    .filter(file => file && !allowed[test].includes(file)).map(file => [file,
      require("node:crypto").createHash("sha256").update(fs.readFileSync(join(workspace, file))).digest("hex")]));
  config.permission = {
    "*": "deny", read: "allow", glob: "allow", grep: "allow", edit: "allow", task: "allow", todowrite: "allow", codebase_search: "allow",
    "sovereign_background_process": "allow", background_process: "allow",
    bash: { "*": "deny", "node --check server.mjs": "allow", "node --test smoke.test.mjs": "allow",
      "node browser.smoke.cjs": "allow", "node browser.smoke.cjs --stub": "allow",
      "node smoke.cjs": "allow", "python -m unittest smoke": "allow", "git status*": "allow",
      "ls*": "allow", "Get-ChildItem*": "allow", "Get-Location": "allow" },
    external_directory: "deny",
  };
  const configFile = join(folder, "kilo.json");
  fs.writeFileSync(configFile, JSON.stringify(config));
  let app, page, start, complete;
  let status = "incomplete", error;
  const screenshot = async name => page.screenshot({path: join(folder, name + ".png")});
  const output = {family, test, baselineTree: run("git", ["rev-parse", "HEAD^{tree}"], workspace, env).stdout.trim(), startedAt: new Date().toISOString()};
  try {
    app = await _electron.launch({
      executablePath: join(candidate, "Sovereign IDE.exe"),
      args: ["--user-data-dir=" + profile, "--extensions-dir=" + profile + "/extensions", "--skip-welcome", "--disable-workspace-trust", workspace],
      env: {...env, ...(test === "test1" && {SOVEREIGN_BROWSER_DRIVER: require.resolve(process.env.SOVEREIGN_PLAYWRIGHT_PATH || "playwright"),
        SOVEREIGN_PLAYWRIGHT_PATH: join(__dirname, "browser-evidence.cjs")}), KILO_CONFIG: configFile, KILO_CONFIG_CONTENT: "{}", SOVEREIGN_BACKEND_LABEL: "Ubuntu Ollama",
        SOVEREIGN_BACKEND_LAUNCHER: "", SOVEREIGN_BACKEND_PEER: "",
        KILO_DISABLE_EXTERNAL_SKILLS: "1", KILO_DISABLE_CLAUDE_CODE_SKILLS: "1",
        XDG_CONFIG_HOME: join(folder, "config"), XDG_DATA_HOME: join(folder, "data")},
      timeout: 60000,
    });
    page = await app.firstWindow();
    const explorer = page.locator('.panel [role="tab"][aria-label^="Explorer"]').first();
    if (await explorer.isVisible()) await explorer.click();
    const frame = await page.frameLocator('iframe.webview[src*="kilocode.kilo-code"]').locator("iframe#active-frame").elementHandle({timeout: 60000});
    const chat = await frame.contentFrame();
    assert(chat, "The chat webview must be attached.");
    await chat.getByText("Backend not connected", {exact: true}).waitFor({timeout: 60000});
    assert.equal(await chat.getByRole("button", {name: /^Select model/}).count(), 0);
    await chat.getByRole("button", {name: "Backend connections"}).click();
    await screenshot("01-backend");
    await chat.getByRole("button", {name: "Ubuntu Ollama Connect", exact: true}).click({timeout: 35000});
    const picker = chat.getByRole("button", {name: /^Select model/});
    await picker.first().click({timeout: 45000});
    await chat.getByRole("button", {name: family === "gemma" ? "Gemma" : "Qwen", exact: true}).click();
    const search = chat.locator(".model-selector-search");
    if (await search.isVisible()) await search.press("Escape");
    const selected = family === "gemma" ? /Select model: Gemma 4 E4B/ : /Select model: Qwen 3.5/;
    await chat.getByRole("button", {name: selected}).waitFor({timeout: 25000});
    const indexing = chat.getByRole("button", {name: "Indexing settings", exact: true});
    if (await indexing.isVisible()) await indexing.click();
    else {
      await chat.getByRole("button", {name: "More actions", exact: true}).click();
      await chat.getByRole("menuitem", {name: /Indexing settings/}).click();
    }
    let settings;
    const settingsDeadline = Date.now() + 30000;
    while (!settings && Date.now() < settingsDeadline) {
      for (const openFrame of page.frames()) {
        if (await openFrame.getByText("Enable indexing", {exact: true}).first().isVisible().catch(() => false)) {
          settings = openFrame;
          break;
        }
      }
      if (!settings) await page.waitForTimeout(150);
    }
    assert(settings, "The indexing settings editor must open.");
    const consent = settings.locator('[data-component="switch"]').filter({hasText: "Enable indexing"}).first();
    if (!(await consent.locator("input").isChecked())) await consent.locator('[data-slot="switch-control"]').click();
    await settings.getByText("IDX Complete", {exact: true}).waitFor({timeout: 120000});
    output.indexing = [...bridge.embeddings];
    assert(output.indexing.some(entry => entry.model === local[family].embedding), "Expected the selected family's workspace embeddings.");
    if (family === "gemma") assert(output.indexing.every(entry => entry.numGpu === 0), "EmbeddingGemma must use CPU.");
    const follow = chat.getByRole("button", {name: "Follow Agent", exact: true});
    if (await follow.isVisible()) await follow.click();
    await chat.getByRole("button", {name: "Pin File", exact: true}).waitFor({timeout: 10000});
    const prompt = chat.locator("textarea").last();
    await prompt.fill("Implement the complete task in README.md. Work only in this workspace, preserve the starter tests, run the supplied public check, and report the outcome. Do not install dependencies.");
    await screenshot("02-prompt");
    start = performance.now();
    await prompt.press("Enter");

    const waiting = chat.getByRole("button", {name: /^Stop(?: all agents)?$/i}).first();
    const backendLog = join(folder, "data", "kilo", "log", "opencode.log");
    const database = join(folder, "data", "kilo", "kilo.db");
    let firstEdit = false;
    let lastActive = performance.now();
    let lastFiles = "";
    let idleSince;
    for (;;) {
      const files = run("git", ["status", "--porcelain"], workspace, env).stdout;
      if (files !== lastFiles) { lastFiles = files; lastActive = performance.now(); }
      if (!firstEdit && files.trim()) {
        firstEdit = true;
        await page.waitForTimeout(700);
        await screenshot("03-follow");
        const tabs = await page.locator(".tabs-container .tab.active").allTextContents();
        output.followedTabs = tabs;
      }
      const log = fs.existsSync(backendLog) ? fs.readFileSync(backendLog, "utf8") : "";
      const finished = /message="(?:exiting loop|sovereign verified|sovereign recovery stalled)"/.test(log) && bridge.traffic.length > 0;
      const working = bridge.active.size || await waiting.isVisible();
      output.terminalError = !working && bridge.traffic.length ? terminalError(database, log) : undefined;
      if ((finished && !working) || (output.terminalError && !bridge.active.size)) {
        idleSince ??= performance.now();
        if (performance.now() - idleSince > 5000) break;
      } else {
        idleSince = undefined;
      }
      if (!bridge.active.size && performance.now() - Math.max(start, lastActive, bridge.activity()) > 8 * 60000) {
        throw Error("No model traffic or edit progress for eight minutes.");
      }
      await page.waitForTimeout(1800);
    }
    complete = performance.now();
    await screenshot("04-response");
    const changed = run("git", ["status", "--porcelain", "-z"], workspace, env).stdout.split("\0").filter(Boolean);
    output.changed = changed;
    const bad = changed.filter(line => !allowed[test].includes(line.slice(3)));
    const modelResults = metrics(bridge.traffic);
    output.models = modelResults;
    let log, started;
    const flushDeadline = performance.now() + 5000;
    for (;;) {
      log = fs.readFileSync(backendLog, "utf8");
      started = log.match(/message="sovereign workflow started" session.id=(\S+) model=(\S+)/);
      const logged = started && ["verified", "terminal"].some(event =>
        log.includes('message="sovereign ' + event + '" session.id=' + started[1] + " "));
      if (logged || output.terminalError || performance.now() >= flushDeadline) break;
      await page.waitForTimeout(100);
    }
    output.parallel = parallelReceipts(database, started?.[1]);
    const streams = [...log.matchAll(/message=stream providerID=ollama modelID=(\S+) session.id=(\S+) small=\S+ agent=(\S+) mode=(\S+)/g)];
    const primary = streams.filter((entry) => entry[2] === started?.[1] && entry[3] === "code");
    const workers = streams.filter((entry) => entry[4] === "subagent");
    output.workflow = {
      initialModel: primary.at(0)?.[1],
      codingModels: [...new Set(primary.map((entry) => entry[1]))],
      workerSessions: [...new Set(workers.map((entry) => entry[2]))].length,
      repairs: [...log.matchAll(/message="sovereign repair" session.id=(\S+) action=(\S+) model=(\S+)/g)]
        .filter((entry) => entry[1] === started?.[1]).map((entry) => ({action: entry[2], model: entry[3]})),
      contextRecoveries: [...log.matchAll(/message="sovereign context recovery" session.id=(\S+) action=(\S+) model=(\S+)/g)]
        .filter((entry) => entry[1] === started?.[1]).map((entry) => ({action: entry[2], model: entry[3]})),
      verified: started ? log.includes('message="sovereign verified" session.id=' + started[1] + " ") : false,
    };
    if (output.workflow.initialModel !== local[family].primary) {
      throw Error("No full-workflow evidence for the expected first coding model.");
    }
    if (!modelResults[local[family].primary] || Object.keys(modelResults).some(model => !local[family].models.includes(model))) {
      throw Error("The recorded inference requests did not stay in the selected model family.");
    }
    if (bad.length) output.scopeViolations = bad;
    const gradingStarted = performance.now();
    const grading = test === "test3"
      ? run("python", [join(tests, "test_" + test.slice(4), "grade.py"), workspace], workspace, env, join(folder, "grader.txt"))
      : run(process.execPath, [join(tests, "test_" + test.slice(4), "grade.cjs"), workspace], workspace,
        {...env, SOVEREIGN_TEST_SCREENSHOT: join(folder, "05-browser.png")}, join(folder, "grader.txt"));
    output.gradingSeconds = Math.round(performance.now() - gradingStarted) / 1000;
    output.independentPassed = grading.status === 0;
    const missingParallel = test === "test1" && !output.parallel.some(receipt => receipt.status === "passed" && receipt.events?.some(event => event.phase === "applied"));
    if (output.terminalError) status = "failed-agent";
    else if (bad.length) status = "failed-scope";
    else if (grading.status !== 0) status = "failed-independent-checks";
    else if (missingParallel) status = "failed-parallel";
    else status = output.workflow.verified ? "passed" : "failed-workflow";
    error = grading.error?.message;
  } catch (cause) {
    error = cause.message;
    if (page) await screenshot("error").catch(() => {});
  } finally {
    if (app) await app.close().catch(() => {});
    await bridge.close();
  }
  output.status = status;
  output.finishedAt = new Date().toISOString();
  output.error = error;
  output.seconds = start ? Number(((complete ?? performance.now()) - start).toFixed(0)) / 1000 : null;
  output.models ??= metrics(bridge.traffic);
  output.inference = bridge.traffic.map(request => ({
    model: request.model, route: request.route, finishedAt: request.finishedAt,
    startSeconds: (request.start - start) / 1000, endSeconds: (request.end - start) / 1000,
    httpStatus: request.httpStatus, outputTokens: request.usage?.completion_tokens, evalSeconds: request.evalSeconds,
  }));
  output.artifacts = folder;
  fs.appendFileSync(resultFile, JSON.stringify(output) + "\n");
  console.log(JSON.stringify(output));
}

async function main() {
  if (!fs.existsSync(join(candidate, "Sovereign IDE.exe")) ||
      families.some(family => !local[family]) || cases.some(test => !allowed[test])) {
    throw Error("Usage: node tools/benchmarks/run.cjs <Windows candidate directory> [gemma|qwen ...]");
  }
  console.log("Evidence directory " + root);
  const env = toolchain();
  for (const family of families) {
    for (const test of cases) await attempt(family, test, env);
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
