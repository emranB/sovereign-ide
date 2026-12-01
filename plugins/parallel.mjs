import { execFile, execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { dirname, join } from "node:path";

export const gemmaTiers = [
  { id: "gemma4:12b-it-qat", name: "Gemma 12B" },
  { id: "gemma4:26b-a4b-it-qat", name: "Gemma 26B" },
  { id: "gemma4:31b-it-qat", name: "Gemma 31B" },
];

export function approvedCommand(command) {
  return Array.isArray(command) && command.length > 0 &&
    command.every(arg => typeof arg === "string" && arg.length > 0 && !arg.includes("\0"));
}

export function escalationEnabled(enabled) {
  if (enabled !== true) return false;
  const setting = process.env.SOVEREIGN_AUTO_SWITCH_FILE;
  if (!setting) return true;
  try {
    return readFileSync(setting, "utf8").trim() === "true";
  } catch {
    return false;
  }
}

export function ollamaEndpoint(baseURL, operation) {
  const url = new URL(baseURL ?? "http://ollama:11434");
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) {
    throw new Error("Ollama requires an HTTP or HTTPS endpoint without URL credentials.");
  }
  url.pathname = url.pathname.replace(/\/v1\/?$/, "").replace(/\/$/, "") + "/api/" + operation;
  url.search = "";
  url.hash = "";
  return url;
}

export function ollamaAuthorization(apiKey) {
  return apiKey ? { Authorization: "Bearer " + apiKey } : {};
}

export async function installedGemmaTiers(baseURL, apiKey) {
  try {
    const response = await fetch(ollamaEndpoint(baseURL, "tags"), {
      headers: ollamaAuthorization(apiKey),
      signal: AbortSignal.timeout(3000),
      redirect: "error",
    });
    if (!response.ok) return new Set();
    const data = await response.json();
    if (!Array.isArray(data.models)) return new Set();
    return new Set(data.models.flatMap(entry => [entry?.name, entry?.model])
      .filter(name => typeof name === "string"));
  } catch {
    return new Set();
  }
}

function safePath(path) {
  return typeof path === "string" && path.split("/").every(part =>
    /^[a-zA-Z0-9_-][a-zA-Z0-9_.-]*$/.test(part) && part !== "node_modules");
}

function textFile(directory, path) {
  let full = directory;
  for (const segment of path.split("/")) {
    full = join(full, segment);
    if (lstatSync(full, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error("Symbolic link in " + path);
  }
  if (!existsSync(full)) return null;
  const stat = lstatSync(full);
  if (!stat.isFile() || stat.size > 32768) throw new Error("Expected a regular text file of at most 32 KiB: " + path);
  const bytes = readFileSync(full);
  const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  if (text.includes("\0")) throw new Error("Binary file: " + path);
  return text;
}

function git(directory, args, opts) {
  return execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...args], {
    cwd: directory, timeout: 15000, maxBuffer: 16 * 1024 * 1024, ...opts,
  });
}

function check(directory, command, signal, label) {
  const [bin, ...args] = command;
  const timeout = 30_000;
  return new Promise(resolve => {
    execFile(bin, args, { cwd: directory, timeout, maxBuffer: 128 * 1024, signal }, (error, stdout, stderr) => {
      if (!error) {
        resolve({ passed: true, diagnostic: "" });
        return;
      }
      const timedOut = !signal?.aborted && error.killed && error.signal === "SIGTERM";
      const summary = timedOut ? `${label} timed out after ${timeout / 1000}s.` : `${label} failed.`;
      const output = [stderr.trim(), stdout.trim()].filter(Boolean).join("\n");
      const detail = timedOut ? output.slice(-2100) : (output || error.message).slice(0, 2100);
      resolve({ passed: false, diagnostic: detail ? summary + "\n" + detail : summary });
    });
  });
}

function openOllamaStream(url, apiKey, payload, signal) {
  const request = url.protocol === "https:" ? httpsRequest : httpRequest;
  // A queued Ollama request can hold back headers until it has a runner.
  // Let the caller's abort signal govern both the queue and the stream.
  return new Promise((resolve, reject) => {
    const connection = request(url, {
      method: "POST",
      headers: { ...ollamaAuthorization(apiKey), "content-type": "application/json", "content-length": Buffer.byteLength(payload) },
      signal,
    }, resolve);
    connection.once("error", reject);
    connection.end(payload);
  });
}

async function readOllamaProposal(body) {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const limit = 1024 * 1024;
  let received = 0;
  let pending = "";
  let content = "";
  let finished = false;

  const accept = line => {
    if (!line.trim()) return;
    if (finished) throw new Error("Ollama sent data after completing the proposal.");
    const event = JSON.parse(line);
    if (event.error) throw new Error("Ollama: " + event.error);
    if (typeof event.message?.content === "string") content += event.message.content;
    if (event.done_reason === "length") throw new Error("Ollama reached its generation limit before completing the proposal.");
    finished = event.done === true;
  };
  for await (const bytes of body) {
    received += bytes.length;
    if (received > limit) throw new Error("Ollama proposal stream exceeds the response limit.");
    const lines = (pending + decoder.decode(bytes, { stream: true })).split("\n");
    pending = lines.pop();
    for (const line of lines) accept(line);
  }
  accept(pending + decoder.decode());
  if (!finished) throw new Error("Ollama disconnected before completing the proposal.");
  return JSON.parse(content);
}

export async function ollamaProposal({ url, apiKey, model, task, files, diagnostic, signal }) {
  const encodeFiles = Object.entries(files).map(([path, text]) => ({ path, text }));
  const payload = JSON.stringify({
    model,
    stream: true, think: false,
    options: { temperature: 0, num_ctx: 12288, num_predict: 3072 },
    format: {
      type: "object", additionalProperties: false, required: ["files"],
      properties: { files: {
        type: "array", items: {
          type: "object", additionalProperties: false, required: ["path", "content"],
          properties: { path: { type: "string" }, content: { type: "string" } },
        },
      } },
    },
    messages: [{
      role: "system",
      content: "Implement the requested code change. Return JSON with a files array of {path,content} for files you change. Use exactly the allowed paths. Each content is the complete file. Context-only files cannot be edited. Preserve unrelated behavior.",
    }, {
      role: "user",
      content: JSON.stringify({ request: task.request, allowedPaths: task.files, files: encodeFiles, previousFailure: diagnostic }),
    }],
  });
  const response = await openOllamaStream(ollamaEndpoint(url, "chat"), apiKey, payload, signal);
  if (response.statusCode < 200 || response.statusCode >= 300) {
    response.destroy();
    throw new Error("Ollama returned HTTP " + response.statusCode);
  }
  return readOllamaProposal(response);
}

function validateProposal(proposal, paths) {
  if (!Array.isArray(proposal?.files) || !proposal.files.length) {
    throw new Error("Return a files array with at least one complete file proposal.");
  }
  const seen = new Set();
  for (const file of proposal.files) {
    if (typeof file?.path !== "string") throw new Error("Each proposed file needs a path string.");
    const path = JSON.stringify(file.path.slice(0, 120));
    if (!paths.includes(file.path)) {
      throw new Error(`Proposed path ${path} is outside this branch. Allowed paths: ${paths.join(", ")}.`);
    }
    if (seen.has(file.path)) throw new Error(`Proposed path ${path} appears more than once.`);
    if (typeof file.content !== "string" || file.content.includes("\0") || Buffer.byteLength(file.content) > 32768) {
      throw new Error(`Provide complete text for ${path} as a string of at most 32 KiB without NUL bytes.`);
    }
    seen.add(file.path);
  }
  return proposal.files;
}

export async function runParallelRepair({
  directory, scratchHome, branches, checks, providerID, model, escalation,
  plans = {}, contracts = {}, integrationBranch, url, apiKey, signal,
  propose = ollamaProposal, installed = () => installedGemmaTiers(url, apiKey), report = () => {},
}) {
  if (!Array.isArray(branches) || branches.length < 2 || branches.length > 3) {
    throw new Error("Provide two or three independent branches");
  }
  if (providerID !== "ollama" || !model) throw new Error("Parallel verification requires a selected Ollama model");
  if (!approvedCommand(checks?.gate) || !approvedCommand(checks?.behavior)) {
    throw new Error("Configure approved integration gate and behavior checks");
  }

  const claimed = new Set();
  const names = new Set();
  for (const branch of branches) {
    if (!Object.hasOwn(plans, branch.name) || names.has(branch.name) ||
        !Array.isArray(branch.files) || !branch.files.length || !Array.isArray(branch.context) ||
        typeof branch.request !== "string" || !branch.request.trim() || branch.request.length > 6000 ||
        !approvedCommand(plans[branch.name])) {
      throw new Error("Every branch must name a distinct configured check and list its files");
    }
    names.add(branch.name);
    for (const path of [...branch.files, ...branch.context]) {
      if (!safePath(path)) throw new Error("Invalid workspace path: " + path);
      textFile(directory, path);
    }
    for (const file of branch.files) {
      if (claimed.has(file) || [...claimed].some(path => path.startsWith(file + "/") || file.startsWith(path + "/"))) {
        throw new Error("Branch file scopes overlap: " + file);
      }
      claimed.add(file);
    }
  }

  for (const [name, command] of Object.entries(contracts)) {
    if (!names.has(name) || !approvedCommand(command)) {
      throw new Error("Each contract check must be an approved command for a configured branch: " + name);
    }
  }
  if (integrationBranch && !names.has(integrationBranch)) throw new Error("Unknown integration repair branch");

  const scratch = mkdtempSync(join(scratchHome, "parallel-"));
  const worktrees = [];
  const snapshot = () => {
    const index = join(scratch, "index");
    const env = { ...process.env, GIT_INDEX_FILE: index };
    try {
      git(directory, ["read-tree", "HEAD"], { env });
      git(directory, ["add", "-u", "--", "."], { env });
      return git(directory, ["write-tree"], { env }).toString().trim();
    } finally {
      rmSync(index, { force: true });
    }
  };
  const addWorktree = (name, base) => {
    const path = join(scratch, name);
    git(directory, ["worktree", "add", "--quiet", "--detach", path, base]);
    worktrees.push(path);
    return path;
  };
  try {
    const original = snapshot();
    for (const path of claimed) {
      const tracked = git(directory, ["ls-files", "--", path]).length > 0;
      if (!tracked && existsSync(join(directory, path))) throw new Error("Untracked file already exists: " + path);
    }
    const base = git(directory, ["-c", "user.name=Sovereign", "-c", "user.email=sovereign@localhost",
      "commit-tree", original, "-p", "HEAD", "-m", "Parallel verification snapshot"]).toString().trim();
    const work = branches.map((branch, index) => ({ branch, path: addWorktree("branch-" + index, base) }));
    const combined = addWorktree("integration", base);
    const verifyBranch = async (path, name) => {
      if (Object.hasOwn(contracts, name)) {
        const contract = await check(path, contracts[name], signal, `Branch "${name}" contract check`);
        if (!contract.passed) return contract;
      }
      return check(path, plans[name], signal, `Branch "${name}" behavior check`);
    };
    const runBranch = async ({ branch, path, startingModel = model, priorFailure = "",
      verify = () => verifyBranch(path, branch.name) }) => {
      const allowed = [...new Set([...branch.files, ...branch.context])];
      const files = Object.fromEntries(allowed.map(file => [file, textFile(path, file)]));
      if (JSON.stringify(files).length > 24000) throw new Error("Branch context exceeds 24,000 characters: " + branch.name);
      let tier = gemmaTiers.findIndex(entry => entry.id === startingModel);
      let current = startingModel;
      let repairedAtHighestTier = false;
      let verificationFailure = priorFailure;
      let diagnostic = priorFailure;
      for (let attempt = 0; ; attempt++) {
        signal?.throwIfAborted();
        report({ branch: branch.name, phase: "attempt", model: current, attempt: attempt + 1 });
        let reason = "verification";
        let errorDetail;
        try {
          const proposal = validateProposal(await propose({ url, apiKey, model: current, task: branch, files, diagnostic, signal }), branch.files);
          signal?.throwIfAborted();
          const changed = proposal.filter(item => textFile(path, item.path) !== item.content);
          if (!changed.length && verificationFailure) {
            reason = "unchanged";
            diagnostic = verificationFailure + "\nThe proposal repeated the same failing code. Change the candidate before checking again.";
          } else {
            verificationFailure = "";
            for (const item of changed) {
              const target = join(path, item.path);
              mkdirSync(dirname(target), { recursive: true });
              writeFileSync(target, item.content);
              files[item.path] = item.content;
            }
            const status = await verify();
            signal?.throwIfAborted();
            if (status.passed) {
              for (const file of branch.files) textFile(path, file);
              git(path, ["add", "--", ...branch.files]);
              const patch = git(path, ["diff", "--cached", "--binary", "HEAD", "--", ...branch.files]);
              if (patch.length) {
                report({ branch: branch.name, phase: "passed", model: current, attempt: attempt + 1 });
                return { branch: branch.name, model: current, patch };
              }
              verificationFailure = "The approved check passed, but the worker made no changes.";
            } else {
              verificationFailure = status.diagnostic;
              if (status.modified) return { branch: branch.name, model: current, diagnostic: verificationFailure };
            }
            diagnostic = verificationFailure;
          }
        } catch (error) {
          signal?.throwIfAborted();
          reason = "worker-error";
          errorDetail = error instanceof Error ? error.message : String(error);
          diagnostic = verificationFailure ? verificationFailure + "\nLatest attempt failed: " + errorDetail : errorDetail;
        }
        report({ branch: branch.name, phase: "failed", model: current, attempt: attempt + 1, reason, diagnostic, error: errorDetail });
        if (attempt === 0) continue;
        const available = tier < 0 || !escalationEnabled(escalation) ? new Set() : await installed();
        const next = tier < 0 ? undefined : gemmaTiers.slice(tier + 1).find(entry => available.has(entry.id));
        if (!next && current !== startingModel && !repairedAtHighestTier) {
          repairedAtHighestTier = true;
          continue;
        }
        if (!next || !escalationEnabled(escalation)) return { branch: branch.name, model: current, diagnostic };
        current = next.id;
        tier = gemmaTiers.indexOf(next);
      }
    };
    const results = await Promise.all(work.map(item =>
      runBranch(item).catch(error => ({ branch: item.branch.name, error: error.message }))));
    signal?.throwIfAborted();
    if (results.some(result => !result.patch)) return { status: "branch-failed", branches: results.map(({ patch, ...result }) => result) };
    for (const { patch } of results) git(combined, ["apply", "--index", "--binary", "-"], { input: patch });
    const verifyIntegration = async () => {
      const fingerprint = () => [
        git(combined, ["write-tree"]).toString(),
        git(combined, ["diff", "--no-ext-diff", "--binary", "--"]),
      ];
      const [index, working] = fingerprint();
      for (const [name, command] of Object.entries({ gate: checks.gate, behavior: checks.behavior })) {
        const result = await check(combined, command, signal, `Integration ${name} check`);
        signal?.throwIfAborted();
        const [currentIndex, currentWorking] = fingerprint();
        if (index !== currentIndex || !working.equals(currentWorking)) {
          const diagnostic = "An integration check modified the candidate or its index.";
          report({ phase: "integration-" + name, passed: false, diagnostic });
          return { passed: false, check: name, diagnostic, modified: true };
        }
        report({ phase: "integration-" + name, ...result });
        if (!result.passed) return { ...result, check: name };
      }
      return { passed: true };
    };
    const initial = await verifyIntegration();
    if (!initial.passed) {
      const index = branches.findIndex(branch => branch.name === integrationBranch);
      if (index < 0 || initial.modified) return { status: "integration-failed", check: initial.check, diagnostic: initial.diagnostic };
      const repair = await runBranch({
        branch: branches[index], path: combined, startingModel: results[index].model,
        priorFailure: initial.diagnostic,
        verify: verifyIntegration,
      });
      if (!repair.patch) return { status: "integration-failed", diagnostic: repair.diagnostic };
      results[index] = repair;
    }
    if (git(combined, ["diff", "--name-only", "-z"]).length) {
      return { status: "integration-failed", diagnostic: "Checks modified tracked files outside the verified candidate." };
    }
    if (snapshot() !== original) return { status: "workspace-changed" };
    for (const path of claimed) {
      if (textFile(directory, path) !== textFileFromBase(base, path, directory)) {
        return { status: "workspace-changed", path };
      }
    }
    const patch = git(combined, ["diff", "--cached", "--binary", base, "--"]);
    git(directory, ["apply", "--check", "--binary", "-"], { input: patch });
    signal?.throwIfAborted();
    git(directory, ["apply", "--binary", "-"], { input: patch });
    report({ phase: "applied", branches: results.length });
    return { status: "passed", branches: results.map(({ branch, model }) => ({ branch, model })) };
  } finally {
    const cleanupErrors = [];
    for (const path of worktrees.reverse()) {
      try {
        git(directory, ["worktree", "remove", "--force", path]);
      } catch (error) {
        cleanupErrors.push(error);
      }
    }
    if (cleanupErrors.length) throw new AggregateError(cleanupErrors, "Could not remove isolated worktrees at " + scratch);
    rmSync(scratch, { recursive: true, force: true });
  }
}

function textFileFromBase(base, path, directory) {
  const entry = git(directory, ["ls-tree", "-z", base, "--", path]);
  if (entry.length === 0) return null;
  return new TextDecoder("utf-8", { fatal: true }).decode(git(directory, ["show", base + ":" + path]));
}
