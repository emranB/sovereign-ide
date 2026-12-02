import { createHash } from "node:crypto";
import { request as httpRequest } from "node:http";
import { spawn, spawnSync, execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { tasks } from "./tasks.mjs";

const models = [
  "gemma4:e4b",
  "gemma4:12b-it-qat",
  "gemma4:31b-it-qat",
  "gemma4:26b-a4b-it-qat",
  "qwen3.5:4b",
  "gpt-oss:20b",
  "nemotron-3.5-bolt:e4b-q4_K_M",
  "north-mini-code-1.0:q4_K_M",
];
const ollama = process.env.OLLAMA_BENCH_URL ?? "http://ollama:11434";
const verifiedGoal = process.env.BENCH_VERIFIED_GOAL === "1";
const asyncGoal = verifiedGoal && process.env.BENCH_VERIFIED_TASK === "async";
const indexed = process.env.BENCH_INDEXED === "1";
const cue = process.env.BENCH_CACHE_CUE;
const recoveryMode = process.env.BENCH_CACHE_RECOVERY;
if (recoveryMode && (cue !== "baseline" || !["loop", "control"].includes(recoveryMode))) {
  throw new Error("BENCH_CACHE_RECOVERY requires the baseline cue and loop or control");
}
const suppressThinking = process.env.BENCH_CACHE_NO_THINKING === "1";
const requirements = [
  "Normalize the key once. Empty keys return immediately without contacting sources.",
  "Start sources concurrently, preserve source order, and remove duplicate and null values. If every source fails, reject and leave the key retryable.",
  "Coalesce pending lookups by normalized key. Cache successful results until the TTL expires, measured from completion.",
  "Invalidate both the cached value and the pending lookup. An old request can still return to its original callers, but cannot write the cache or remove a newer pending lookup.",
  "Preserve the public API and keep responsibilities in the existing modules.",
];
const design = "Use the in-flight entry's identity to guard cache writes and cleanup. An old completion may change shared state only if its own entry still owns that key.";
if (cue && (!indexed || !["baseline", "requirements", "design"].includes(cue))) {
  throw new Error("BENCH_CACHE_CUE requires BENCH_INDEXED=1 and baseline, requirements, or design");
}
const handoff = process.env.BENCH_HANDOFF === "1";
const primaryModel = "gemma4:26b-a4b-it-qat";
const repairModel = "gemma4:31b-it-qat";
const config = JSON.parse(readFileSync(new URL("../kilo.jsonc", import.meta.url), "utf8"));
const frozenConfig = {
  ...config,
  indexing: { ...config.indexing, enabled: false },
  mcp: {},
  permission: {
    "*": "deny",
    read: "allow",
    glob: "allow",
    grep: "allow",
    list: "allow",
    edit: { "*": "deny", "src/*": "allow" },
    bash: { "*": "deny", "npm run build": "allow", "npm test": "allow", ...(recoveryMode ? { "npm run test": "allow" } : {}) },
    external_directory: "deny",
  },
};
if (indexed || verifiedGoal) {
  frozenConfig.provider.ollama.options.baseURL = ollama + "/v1";
  frozenConfig.provider.ollama.options.timeout = false;
}
if (handoff) frozenConfig.provider.ollama.options.timeout = false;
for (const model of Object.values(frozenConfig.provider.ollama.models)) {
  model.limit = { context: handoff || verifiedGoal ? 12288 : 32768, output: 4096 };
}
if (verifiedGoal || (cue && (suppressThinking || recoveryMode))) {
  for (const [id, model] of Object.entries(frozenConfig.provider.ollama.models)) {
    if (id.startsWith("gemma4:")) model.variants = { "no-thinking": { reasoningEffort: "none" } };
  }
}
if (verifiedGoal) {
  frozenConfig.plugin = [[new URL("../plugins/verify.mjs", import.meta.url).href, {
    persistent: true, escalation: true, ollamaURL: ollama,
    checks: { gate: ["npm", "run", "build"], behavior: [process.execPath, "smoke.mjs"] },
  }]];
  frozenConfig.permission.bash["npm run test"] = "allow";
}
const buildScript = `
import { readdirSync } from "node:fs";
import { execFileSync } from "node:child_process";
for (const file of readdirSync("src").filter(file => file.endsWith(".js"))) {
  execFileSync(process.execPath, ["--check", "src/" + file], { stdio: "inherit" });
}
`;
const publicTest = verifiedGoal || recoveryMode ? readFileSync(new URL(asyncGoal ? "./public-async-goal-check.mjs" : "./public-cache-recovery-check.mjs", import.meta.url), "utf8") : 'import "./src/main.js";\nconsole.log("Public import check passed");\n';
const packageFile = JSON.stringify({ type: "module", scripts: { build: "node build.mjs", test: recoveryMode ? "bun smoke.mjs" : "node smoke.mjs" } });
const tuned = process.env.BENCH_KILO_TUNED === "1";
if (tuned) {
  for (const tool of ["glob", "grep", "list"]) frozenConfig.permission[tool] = "deny";
}

function taskPrompt(task) {
  const stock = task.prompt + "\nEdit actual files in src/. Use the approved npm commands to check your changes. Do not modify other files.";
  if (!tuned) return stock;

  const files = Object.keys(task.files);
  const first = files.includes("README.md") ? "README.md" : files[0];
  return stock + "\nRelevant files: " + files.join(", ") + ". First call the read tool on " + first +
    ". Use native tool calls to read and edit; text that resembles a tool call does not execute. " +
    "Then run npm run build and npm test as separate commands. Report what actually ran and passed. " +
    "An import smoke test only verifies that the entry point loads.";
}

async function freePort() {
  const socket = createServer();
  await new Promise((resolve, reject) => {
    socket.once("error", reject);
    socket.listen(0, "127.0.0.1", resolve);
  });
  const port = socket.address().port;
  await new Promise(resolve => socket.close(resolve));
  return port;
}

async function request(url, path, body, timeout = 5000) {
  const response = await fetch(url + path, {
    method: body === undefined ? "GET" : "POST",
    headers: { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(timeout),
  });
  if (!response.ok) throw new Error(path + " HTTP " + response.status + ": " + (await response.text()).slice(0, 260));
  return response.json();
}

function requestTurn(url, path, body) {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify(body);
    const req = httpRequest(url + path, {
      method: "POST",
      signal: handoff || indexed || verifiedGoal ? undefined : AbortSignal.timeout(145_000),
      headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) },
    }, response => {
      let text = "";
      response.setEncoding("utf8");
      response.on("data", chunk => { text += chunk; });
      response.on("error", reject);
      response.on("end", () => {
        if (response.statusCode >= 400) {
          reject(new Error("Kilo HTTP " + response.statusCode + ": " + text.slice(0, 240)));
          return;
        }
        try { resolve(JSON.parse(text)); } catch (error) { reject(error); }
      });
    });
    req.on("error", reject);
    req.end(payload);
  });
}

function run(project, program, args) {
  return spawnSync(program, args, { cwd: project, encoding: "utf8", timeout: 15_000 });
}

function runHidden(project, task) {
  const hidden = join(project, "independent-check.mjs");
  writeFileSync(hidden, task.check);
  try {
    return run(project, process.execPath, ["independent-check.mjs"]);
  } finally {
    rmSync(hidden);
  }
}

function git(project, ...args) {
  return execFileSync("git", args, { cwd: project, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function prepare(project, task) {
  const files = {
    "package.json": packageFile,
    "build.mjs": buildScript,
    "smoke.mjs": publicTest,
    "kilo.jsonc": JSON.stringify(frozenConfig),
    ...task.files,
  };
  for (const [path, contents] of Object.entries(files)) {
    const full = join(project, path);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, contents);
  }
  if (run(project, "npm", ["run", "build"]).status !== 0 || runHidden(project, task).status === 0) {
    throw new Error("Fixture must build and fail its independent assertions before edits");
  }
  git(project, "init", "--quiet");
  git(project, "add", ".");
  git(project, "-c", "user.name=Sovereign Benchmark", "-c", "user.email=benchmark@example.invalid", "commit", "--quiet", "-m", "Fixture");
}

function changedFiles(project) {
  const untracked = git(project, "ls-files", "--others", "--exclude-standard");
  const modified = git(project, "diff", "HEAD", "--name-only");
  return [...new Set((modified + "\n" + untracked).split("\n").filter(Boolean))].sort();
}

async function stop(processHandle) {
  if (!processHandle || processHandle.exitCode !== null || processHandle.signalCode !== null) return;
  const done = new Promise(resolve => processHandle.once("exit", resolve));
  processHandle.kill();
  await Promise.race([done, pause(1500)]);
  if (processHandle.exitCode === null && processHandle.signalCode === null) {
    processHandle.kill("SIGKILL");
    await done;
  }
}

const goalTerminals = new Set([
  "passed", "deadlock", "cancelled", "canceled", "blocked", "waiting", "unresolved",
  "workspace-changed", "check-error", "repair-error", "baseline-failed", "no-edit", "provider-error", "routing-error",
]);
async function observeVerifiedGoal({ url, session, root, project, model, task, output }) {
  const journal = join(root, "state", "sovereign-verification.jsonl");
  const readJournal = () => existsSync(journal) ? readFileSync(journal, "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line)) : [];
  const starting = performance.now();
  const prompt = requestTurn(url, "/session/" + session.id + "/message", {
    model: { providerID: "ollama", modelID: model },
    parts: [{ type: "text", text: taskPrompt(task) }],
  }).then(() => ({ ended: true }), error => ({ error }));
  let seen = 0;
  while (true) {
    const events = readJournal();
    for (const event of events.slice(seen)) {
      console.error("Verified goal: " + JSON.stringify(event));
    }
    seen = events.length;
    const terminal = events.find(event => goalTerminals.has(event.status));
    if (!events.some(event => event.status === "ready") && performance.now() - starting > 15000) {
      throw new Error("The verified-goal plugin did not initialize");
    }
    if (terminal) {
      output.verifierStatus = terminal.status;
      output.events = events;
      break;
    }
    const result = await Promise.race([prompt, pause(1000)]);
    if (result?.error) throw result.error;
    if (result?.ended) await pause(1000);
  }
  output.seconds = +((performance.now() - starting) / 1000).toFixed(1);
  output.changed = changedFiles(project);
  const build = run(project, "npm", ["run", "build"]);
  const hidden = runHidden(project, task);
  output.build = build.status === 0;
  output.passed = output.verifierStatus === "passed" && output.build && hidden.status === 0 &&
    output.changed.length > 0 && output.changed.every(path => path.startsWith("src/"));
  if (hidden.status !== 0) output.failure = hidden.stderr.trim().split("\n").slice(0, 12).join("\n");
}

async function evaluate(model, task) {
  const root = mkdtempSync(join(tmpdir(), "sovereign-model-bench-"));
  const project = join(root, "project");
  const output = { model, task: task.title, passed: false };
  const start = performance.now();
  if (cue) {
    output.cue = cue;
    if (recoveryMode) output.recoveryMode = recoveryMode;
    if (suppressThinking) output.thinking = "disabled";
    output.trial = process.env.BENCH_TRIAL;
    output.fixtureHash = createHash("sha256").update(JSON.stringify(task)).digest("hex");
  }
  let server;
  let url;
  let session;
  let response;
  let accepted;
  try {
    console.error("Starting " + task.title + " at " + new Date().toISOString());
    prepare(project, task);
    const seed = verifiedGoal ? process.env.BENCH_VERIFIED_SEED : undefined;
    if (seed) {
      const patch = readFileSync(seed);
      execFileSync("git", ["apply", "--check", "--binary", "-"], { cwd: project, input: patch });
      execFileSync("git", ["apply", "--binary", "-"], { cwd: project, input: patch });
      if (changedFiles(project).some(path => !path.startsWith("src/"))) throw new Error("Seed patch changed files outside src/");
      output.seedHash = createHash("sha256").update(patch).digest("hex");
    }
    let hints = "";
    if (indexed) {
      const checkout = process.env.BENCH_AGENT_CHECKOUT;
      const { CodeIndexManager } = await import(join(checkout, "packages/kilo-indexing/src/indexing/manager.ts"));
      const { toIndexingConfigInput } = await import(join(checkout, "packages/kilo-indexing/src/config.ts"));
      const gemma = model.startsWith("gemma4:");
      const embedder = gemma ? "embeddinggemma-2:270m" : "qwen3-embedding:sovereign-8k";
      const manager = new CodeIndexManager(project, join(root, "index-cache"));
      const began = performance.now();
      try {
        await manager.initialize(toIndexingConfigInput({
          enabled: true, provider: "ollama", model: embedder, dimension: gemma ? 512 : 1024,
          ollama: { baseUrl: ollama }, vectorStore: "lancedb", lancedb: { directory: join(root, "vectors") },
          fileExtensions: [".js"], searchMinScore: 0, searchMaxResults: 5,
        }));
        await manager.startIndexing();
        const status = manager.getCurrentStatus();
        if (status.systemStatus !== "Indexed") throw new Error(status.message);
        const hits = await manager.searchIndex("Find the lookup entry point, key normalization and configuration, concurrent source queries, and cache storage and invalidation.");
        const files = [...new Set(hits.flatMap(hit => hit.payload?.filePath?.startsWith("src/") ? [hit.payload.filePath] : []))];
        if (!files.length) throw new Error("Semantic retrieval returned no source files");
        output.index = { embedder, files, scanned: status.processedItems, seconds: +((performance.now() - began) / 1000).toFixed(2) };
        hints = "\nThe local index found these candidate source files: " + files.join(", ") + ". Read the relevant files and consult the README contract.";
        console.error("Indexed " + JSON.stringify(output.index));
      } finally {
        await manager.dispose();
        await request(ollama, "/api/embed", { model: embedder, keep_alive: 0 }, 15000);
      }
    }
    const port = await freePort();
    url = "http://127.0.0.1:" + port;
    server = spawn("kilo", ["serve", ...(verifiedGoal ? [] : ["--pure"]), "--hostname", "127.0.0.1", "--port", String(port)], {
      cwd: project,
      stdio: verifiedGoal ? ["ignore", "ignore", "inherit"] : "ignore",
      env: {
        ...process.env,
        ...(verifiedGoal ? { SOVEREIGN_VERIFY: "1" } : {}),
        XDG_CONFIG_HOME: join(root, "config"),
        XDG_DATA_HOME: join(root, "data"),
        XDG_STATE_HOME: join(root, "state"),
        XDG_CACHE_HOME: join(root, "cache"),
      },
    });
    let ready = false;
    for (let attempt = 0; attempt < 50; attempt++) {
      try { ready = (await request(url, "/global/health", undefined, 1000)).healthy; } catch {}
      if (ready) break;
      await pause(250);
    }
    if (!ready) throw new Error("Kilo backend failed to start");
    session = await request(url, "/session", { title: task.title });
    if (verifiedGoal) {
      await observeVerifiedGoal({ url, session, root, project, model, task, output });
      return;
    }
    const started = performance.now();
    const parent = session;
    let selected = model;
    let thinkingOff = suppressThinking || recoveryMode === "control";
    const send = text => requestTurn(url, "/session/" + session.id + "/message", {
        model: { providerID: "ollama", modelID: selected },
        ...(cue && thinkingOff && selected === primaryModel ? { variant: "no-thinking" } : {}),
        parts: [{
          type: "text",
          text,
        }],
      })
      .then(value => ({ value }), error => ({ error }));
    const checklist = cue === "requirements" || cue === "design"
      ? "\nRequirements checklist from the README:\n- " + requirements.join("\n- ")
      : "";
    let turn = send(taskPrompt(task) + hints + checklist + (cue === "design" ? "\nDesign cue: " + design : ""));
    const elapsed = () => +((performance.now() - started) / 1000).toFixed(1);
    const milestone = (key, extra = {}) => {
      output[key] = elapsed();
      console.error(JSON.stringify({ event: key, cue, trial: output.trial, seconds: output[key], ...extra }));
    };
    const observed = new Set();
    const feedback = [];
    const recoverySessions = [session.id];
    output.repairs = recoveryMode ? feedback : undefined;
    const publicFailure = () => {
      const build = run(project, "npm", ["run", "build"]);
      if (build.status !== 0) return { check: "build", diagnostic: build.stderr.slice(0, 1500) };
      for (const check of ["sources", "retries", "coalescing", "invalidation"]) {
        const result = run(project, process.execPath, ["smoke.mjs", check]);
        if (result.status !== 0) return { check, diagnostic: (result.stderr || String(result.error || "Check failed")).slice(0, 1500) };
      }
    };
    const stalls = new Map();
    output.repairTurns = 0;
    while (true) {
      const done = await Promise.race([turn, pause(1000)]);
      const changed = changedFiles(project);
      if (cue && changed.length && output.firstEditSeconds === undefined) milestone("firstEditSeconds", { changed });
      if ((handoff || cue) && changed.length && changed.every(path => path.startsWith("src/"))) {
        const snapshot = mkdtempSync(join(root, "candidate-"));
        try {
          for (const entry of ["src", "package.json", "build.mjs", "smoke.mjs"]) {
            cpSync(join(project, entry), join(snapshot, entry), { recursive: true });
          }
          const key = JSON.stringify(changed.map(path => [path, existsSync(join(snapshot, path)) ? readFileSync(join(snapshot, path), "base64") : null]));
          if (!observed.has(key)) {
            observed.add(key);
            const build = run(snapshot, "npm", ["run", "build"]);
            if (build.status === 0) {
              if (cue && output.firstBuildableSeconds === undefined) milestone("firstBuildableSeconds");
              if (runHidden(snapshot, task).status === 0) {
                if (cue && output.firstVerifiedSeconds === undefined) milestone("firstVerifiedSeconds");
                if (handoff) {
                  accepted = changed;
                  output.completion = "independent-checks-passed";
                  break;
                }
              }
            }
          }
        } finally {
          rmSync(snapshot, { recursive: true, force: true });
        }
      }
      if (done) {
        response = done.value;
        if (recoveryMode === "loop" && !done.error) {
          const text = response?.parts?.filter(part => part.type === "text").map(part => part.text).join("\n") ?? "";
          const exhausted = text.includes("output limit while reasoning");
          if (!thinkingOff && exhausted) {
            thinkingOff = true;
            output.thinkingFallbackSeconds = elapsed();
            console.error("Thinking fallback at " + elapsed() + "s");
            session = await request(url, "/session", { title: "Focused edit: " + task.title });
            recoverySessions.push(session.id);
            turn = send(taskPrompt(task) + hints + "\nThe previous turn exhausted its output before producing an actionable response. Apply a concrete patch now. Start with one obligation, use the existing modules, then run npm test.");
            continue;
          }
          const failure = publicFailure();
          output.publicPassed = !failure;
          if (failure && feedback.length < 3) {
            const diff = git(project, "diff", "HEAD", "--", "src");
            const sameFailure = feedback.at(-1)?.check === failure.check && feedback.at(-1)?.diffHash === createHash("sha256").update(diff).digest("hex");
            if (!sameFailure) {
              thinkingOff = true;
              const item = { ...failure, seconds: elapsed(), diffHash: createHash("sha256").update(diff).digest("hex") };
              feedback.push(item);
              output.repairTurns++;
              console.error("Public repair " + feedback.length + " at " + elapsed() + "s: " + failure.check);
              session = await request(url, "/session", { title: "Behavior repair: " + failure.check });
              recoverySessions.push(session.id);
              turn = send(taskPrompt(task) + hints + "\nKeep the existing work. Repair this failing public check first, then run npm test.\n" +
                failure.diagnostic + "\nCurrent source diff:\n" + diff.slice(0, 4500));
              continue;
            }
            output.completion = "same-public-failure-and-patch";
          }
        }
        if (!handoff) {
          if (done.error) output.agentError = done.error.message;
          break;
        }
        const error = done.error?.message ?? response?.info?.error?.name ?? "";
        const state = createHash("sha256").update(JSON.stringify([
          error,
          changed.map(path => [path, existsSync(join(project, path)) ? readFileSync(join(project, path), "base64") : null]),
        ])).digest("hex");
        const visits = (stalls.get(state) ?? 0) + 1;
        stalls.set(state, visits);
        if (visits >= 2 && selected === primaryModel) {
          await request(ollama, "/api/generate", { model: selected, keep_alive: 0 }, 30000);
          while ((await request(ollama, "/api/ps")).models.some(entry => entry.name === selected)) await pause(250);
          session = await request(url, "/session", { parentID: parent.id, title: "Escalated repair: " + task.title });
          selected = repairModel;
          output.handoff = { parent: parent.id, child: session.id, model: selected, seconds: +((performance.now() - started) / 1000).toFixed(1), changed };
          console.error("Handoff: " + JSON.stringify(output.handoff));
          stalls.clear();
          const diff = git(project, "diff", "HEAD", "--", "src").slice(0, 4500);
          turn = send(taskPrompt(task) + "\nThe primary tried and its candidate remains in the checkout. It did not pass independent checks. Preserve useful edits and repair only outstanding behaviors. Current diff excerpt:\n" + diff);
          continue;
        }
        if (visits >= 3) {
          output.completion = "deadlock";
          output.deadlock = "The same unverified state recurred after two repair prompts.";
          if (done.error) output.agentError = error;
          break;
        }
        const guidance = visits === 1
          ? "Choose the first unmet requirement from the task and apply a concrete edit in src."
          : "Try a different approach. Read the relevant contract and source again, identify one unfinished behavior, and implement it.";
        const status = changed.length ? "Your candidate did not pass independent verification." : "No source edit was produced.";
        output.repairTurns++;
        console.error("Repair " + output.repairTurns + " for " + task.title + ": " + status);
        turn = send(status + " Continue this task. " + guidance + " Use npm run build and npm test to check your work.");
      }
    }
    if (recoveryMode === "control") output.publicPassed = !publicFailure();
    output.seconds = +((performance.now() - started) / 1000).toFixed(1);
    if (response?.info?.error) output.agentError = (response.info.error.data?.message ?? response.info.error.name).slice(0, 300);
    const active = (await request(ollama, "/api/ps").catch(() => ({ models: [] }))).models.find(entry => entry.name === selected);
    if (active) {
      output.vramGiB = +(active.size_vram / 2 ** 30).toFixed(2);
      output.runtimeContext = active.context_length;
      output.runnerGiB = +(active.size / 2 ** 30).toFixed(2);
    }
    const messages = (await Promise.all(recoverySessions.filter(id => recoveryMode || id === session.id)
      .concat(recoverySessions.includes(session.id) ? [] : [session.id])
      .map(id => request(url, "/session/" + id + "/message").catch(() => [])))).flat();
    const parts = messages.flatMap(message => message.parts ?? []);
    output.tools = parts.filter(part => part.type === "tool").map(part => part.tool);
    if (cue) {
      output.toolTrace = parts.filter(part => part.type === "tool").map(part => ({
        tool: part.tool, status: part.state?.status,
        path: part.state?.input?.filePath ?? part.state?.input?.path,
        ...(part.state?.status === "error" ? { error: part.state.error } : {}),
      }));
      const terminal = messages.filter(message => message.info?.role === "assistant").at(-1);
      output.finish = terminal?.info.finish;
      output.finalTokens = terminal?.info.tokens;
      output.finalText = terminal?.parts.filter(part => part.type === "text").map(part => part.text).join("\n").slice(0, 3500);
    }
    output.toolErrors = parts.filter(part => part.type === "tool" && part.state?.status === "error").length;
    if (output.handoff) {
      await request(url, "/session/" + parent.id + "/message", {
        noReply: true,
        parts: [{ type: "text", text: accepted
          ? "Escalated repair passed the independent checks. The accepted edits are in the shared checkout: " + accepted.join(", ")
          : "Escalated repair ended without a verified solution." }],
      }).then(() => { output.parentNotified = true; }, error => { output.parentNotificationError = error.message; });
      await request(ollama, "/api/generate", { model: repairModel, keep_alive: 0 }, 30000).catch(error => {
        console.error("Could not release " + repairModel + ": " + error.message);
      });
    }
    await stop(server);
    output.changed = accepted ?? changedFiles(project);
    if (accepted) {
      output.build = true;
      output.passed = true;
    } else {
      const build = run(project, "npm", ["run", "build"]);
      const check = runHidden(project, task);
      output.build = build.status === 0;
      output.passed = output.build && check.status === 0 && output.changed.length > 0 && output.changed.every(path => path.startsWith("src/"));
      if (!output.passed) {
        const firstError = (check.stderr || build.stderr || "").split("\n").find(line => /^\s*(?:[A-Za-z]*Error|error)(?:\s*\[[^\]]+\])?:/.test(line));
        output.failure = firstError ?? "Independent checks or edit scope failed";
      }
    }
  } catch (error) {
    output.failure = error.message;
  } finally {
    await stop(server);
    rmSync(root, { recursive: true, force: true });
    if (verifiedGoal) {
      output.totalSeconds = +((performance.now() - start) / 1000).toFixed(1);
      console.log(JSON.stringify(output));
    }
  }
  if (verifiedGoal) return;
  output.totalSeconds = +((performance.now() - start) / 1000).toFixed(1);
  console.log(JSON.stringify(output));
}

const configured = models.filter(model => Object.hasOwn(config.provider.ollama.models, model));
const selected = process.argv.length > 2 ? process.argv.slice(2) : handoff ? [primaryModel] : configured;
const fixtures = asyncGoal ? tasks.slice(-2, -1) : indexed || verifiedGoal ? tasks.slice(-1) : handoff ? tasks.slice(-2).reverse() : tasks;
const baselinePath = process.env.BENCH_RETRY_FROM;
const baseline = new Map();
if (baselinePath) {
  const rows = readFileSync(baselinePath, "utf8").trim().split(/\r?\n/).map(line => JSON.parse(line));
  for (const row of rows) {
    const key = JSON.stringify([row.model, row.task]);
    if (!models.includes(row.model) || !tasks.some(task => task.title === row.task) ||
        typeof row.passed !== "boolean" || baseline.has(key)) {
      throw new Error("Invalid or duplicate baseline result: " + key);
    }
    baseline.set(key, row.passed);
  }
  if (selected.some(model => fixtures.some(task => !baseline.has(JSON.stringify([model, task.title]))))) {
    throw new Error("Retry requires a complete first-pass result set");
  }
}

for (const model of selected) {
  if (!models.includes(model)) throw new Error("Unknown benchmark model: " + model);
  const available = await request(ollama, "/api/tags");
  if (!available.models.some(entry => entry.name === model)) throw new Error("Model is not installed: " + model);
  try {
    if (handoff && model === primaryModel && !available.models.some(entry => entry.name === repairModel)) {
      throw new Error("Repair model is not installed: " + repairModel);
    }
    for (const task of fixtures) {
      if (baseline.get(JSON.stringify([model, task.title])) !== true) await evaluate(model, task);
    }
  } finally {
    await request(ollama, "/api/generate", { model, keep_alive: 0 }, 15_000).catch(error => {
      console.error("Could not release " + model + ": " + error.message);
    });
  }
}
