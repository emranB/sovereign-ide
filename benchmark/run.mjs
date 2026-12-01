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
    bash: { "*": "deny", "npm run build": "allow", "npm test": "allow" },
    external_directory: "deny",
  },
};
if (handoff) frozenConfig.provider.ollama.options.timeout = false;
for (const model of Object.values(frozenConfig.provider.ollama.models)) {
  model.limit = { context: handoff ? 12288 : 32768, output: 4096 };
}
const buildScript = `
import { readdirSync } from "node:fs";
import { execFileSync } from "node:child_process";
for (const file of readdirSync("src").filter(file => file.endsWith(".js"))) {
  execFileSync(process.execPath, ["--check", "src/" + file], { stdio: "inherit" });
}
`;
const publicTest = 'import "./src/main.js";\nconsole.log("Public import check passed");\n';
const packageFile = JSON.stringify({ type: "module", scripts: { build: "node build.mjs", test: "node smoke.mjs" } });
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
      signal: handoff ? undefined : AbortSignal.timeout(145_000),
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
  if (processHandle?.exitCode !== null || processHandle.signalCode !== null) return;
  const done = new Promise(resolve => processHandle.once("exit", resolve));
  processHandle.kill();
  await Promise.race([done, pause(1500)]);
  if (processHandle.exitCode === null && processHandle.signalCode === null) {
    processHandle.kill("SIGKILL");
    await done;
  }
}

async function evaluate(model, task) {
  const root = mkdtempSync(join(tmpdir(), "sovereign-model-bench-"));
  const project = join(root, "project");
  const output = { model, task: task.title, passed: false };
  const start = performance.now();
  let server;
  let url;
  let session;
  let response;
  let accepted;
  try {
    console.error("Starting " + task.title + " at " + new Date().toISOString());
    prepare(project, task);
    const port = await freePort();
    url = "http://127.0.0.1:" + port;
    server = spawn("kilo", ["serve", "--pure", "--hostname", "127.0.0.1", "--port", String(port)], {
      cwd: project,
      stdio: "ignore",
      env: {
        ...process.env,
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
    const started = performance.now();
    const parent = session;
    let selected = model;
    const send = text => requestTurn(url, "/session/" + session.id + "/message", {
        model: { providerID: "ollama", modelID: selected },
        parts: [{
          type: "text",
          text,
        }],
      })
      .then(value => ({ value }), error => ({ error }));
    let turn = send(taskPrompt(task));
    const observed = new Set();
    const stalls = new Map();
    output.repairTurns = 0;
    while (true) {
      const done = await Promise.race([turn, pause(1000)]);
      const changed = changedFiles(project);
      if (handoff && changed.length && changed.every(path => path.startsWith("src/"))) {
        const snapshot = mkdtempSync(join(root, "candidate-"));
        try {
          for (const entry of ["src", "package.json", "build.mjs", "smoke.mjs"]) {
            cpSync(join(project, entry), join(snapshot, entry), { recursive: true });
          }
          const key = JSON.stringify(changed.map(path => [path, existsSync(join(snapshot, path)) ? readFileSync(join(snapshot, path), "base64") : null]));
          if (!observed.has(key)) {
            observed.add(key);
            const build = run(snapshot, "npm", ["run", "build"]);
            if (build.status === 0 && runHidden(snapshot, task).status === 0) {
              accepted = changed;
              output.completion = "independent-checks-passed";
              break;
            }
          }
        } finally {
          rmSync(snapshot, { recursive: true, force: true });
        }
      }
      if (done) {
        response = done.value;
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
    output.seconds = +((performance.now() - started) / 1000).toFixed(1);
    if (response?.info?.error) output.agentError = (response.info.error.data?.message ?? response.info.error.name).slice(0, 300);
    const active = (await request(ollama, "/api/ps").catch(() => ({ models: [] }))).models.find(entry => entry.name === selected);
    if (active) {
      output.vramGiB = +(active.size_vram / 2 ** 30).toFixed(2);
      output.runtimeContext = active.context_length;
      output.runnerGiB = +(active.size / 2 ** 30).toFixed(2);
    }
    const messages = await request(url, "/session/" + session.id + "/message").catch(() => []);
    const parts = messages.flatMap(message => message.parts ?? []);
    output.tools = parts.filter(part => part.type === "tool").map(part => part.tool);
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
        const firstError = (check.stderr || build.stderr || "").split("\n").find(line => /Error|SyntaxError/.test(line));
        output.failure = firstError ?? "Independent checks or edit scope failed";
      }
    }
  } catch (error) {
    output.failure = error.message;
  } finally {
    await stop(server);
    rmSync(root, { recursive: true, force: true });
  }
  output.totalSeconds = +((performance.now() - start) / 1000).toFixed(1);
  console.log(JSON.stringify(output));
}

const configured = models.filter(model => Object.hasOwn(config.provider.ollama.models, model));
const selected = process.argv.length > 2 ? process.argv.slice(2) : handoff ? [primaryModel] : configured;
const fixtures = handoff ? tasks.slice(-2).reverse() : tasks;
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
