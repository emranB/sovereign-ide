import { createHash, randomUUID } from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import { closeSync, fstatSync, openSync, readSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { devNull } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

export const gemmaTiers = [
  { id: "gemma4:e4b-it-q4_K_M", name: "Gemma E4B" },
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
    const value = JSON.parse(readFileSync(setting, "utf8"));
    return value === true || (value?.autoEscalation === true);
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
    /^[a-zA-Z0-9_-][a-zA-Z0-9_.-]*$/.test(part) && !part.endsWith(".") &&
    part.toLowerCase() !== "node_modules" && !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part));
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
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !/^GIT_(?:CONFIG_(?:COUNT|PARAMETERS|KEY_\d+|VALUE_\d+)|DIR|WORK_TREE|COMMON_DIR|INDEX_FILE)$/i.test(key)
  ));
  return execFileSync("git", ["-c", "core.hooksPath=" + devNull, ...args], {
    cwd: directory, windowsHide: true, timeout: 15000, maxBuffer: 16 * 1024 * 1024,
    ...opts, env: { ...env, ...opts?.env },
  });
}

// The descriptors share one file offset, preserving the writes from both streams.
// Keep the complete receipt outside the disposable worktrees and page only the
// failure excerpt into model context.
function checkExcerpt(fd, size) {
  const page = (offset, count) => {
    const buffer = Buffer.alloc(count);
    return buffer.subarray(0, readSync(fd, buffer, 0, count, offset)).toString("utf8");
  };
  if (size <= 2600) return page(0, size).trim();
  return page(0, 1200).trimEnd() + "\n[… see complete check output …]\n" + page(size - 1400, 1400).trimStart();
}


// V8 can report a promise callback overflow while a test is awaiting a callback
// that will never arrive. Require the complete terminal diagnostic in the check's cwd.
function terminalCallbackOverflow(text, directory) {
  const frame = /(?:^|\n)Exception in PromiseRejectCallback:\r?\n((?:file:\/\/\/|\/|[A-Za-z]:[\\/])[^\r\n]+?):[1-9]\d*(?::[1-9]\d*)?\r?\n[^\r\n]+\r?\n[ \t]*\^+[ \t]*\r?\n(?:[ \t]*\r?\n)*RangeError: Maximum call stack size exceeded$/.exec(text.trimEnd());
  if (!frame) return false;
  let file = frame[1];
  if (file.startsWith("file://")) {
    try { file = fileURLToPath(file); } catch { return false; }
  }
  const local = relative(directory, file);
  return !!local && !isAbsolute(local) && local !== ".." && !local.startsWith(".." + sep);
}

// A failed test followed by silence can leave a listener keeping its runner alive.
// Quiet tests have no deadline. Every additional byte resets the observation clock.
export function failedTestWatchdog(command, value = process.env.SOVEREIGN_FAILED_TEST_IDLE_MS, directory = process.cwd()) {
  const argv = typeof command === "string" ? command.trim().split(/\s+/) : command;
  if (!/^(?:.*[\\/])?node(?:\.exe)?$/i.test(argv[0]?.replace(/^["']|["']$/g, "") ?? "") ||
      !argv.includes("--test") || (typeof command === "string" && /[|;&<>]/.test(command))) return;
  const duration = value === undefined ? 60000 : Number(value);
  if (!Number.isSafeInteger(duration) || duration < 0) throw new Error("Invalid SOVEREIGN_FAILED_TEST_IDLE_MS");
  if (duration === 0) return;
  let lastBytes = -1;
  let changedAt = 0;
  let sawFailure = false;
  let runtimeFault = false;
  return {
    pollMs: Math.min(1000, duration),
    get failedVerdict() { return sawFailure; },
    inspect(bytes, excerpt, now) {
      if (bytes !== lastBytes) {
        lastBytes = bytes;
        changedAt = now;
        const text = excerpt().replace(/\u001b\[[0-9;]*m/g, "");
        runtimeFault = terminalCallbackOverflow(text, directory);
        sawFailure ||= text.split(/\r?\n/).some(line => !/\s#\s*(?:todo|skip)\b/i.test(line) &&
          /^(?:✖ .+ \([\d.]+(?:ms|[µμun]?s)\)|not ok \d+ - .+)$/.test(line));
      }
      if ((sawFailure || runtimeFault) && now - changedAt >= duration) {
        const reason = sawFailure ? "Test runner reported a failed test" : "Node reported a promise callback stack overflow before the test verdict";
        return reason + " and produced no further output for " + duration +
          " ms. Verification stopped before the command exited.";
      }
    },
  };
}

// Copy cited lines and their immediate context from this candidate's declared inputs. Worktrees are
// disposable, so later readers must never resolve these line numbers against HEAD.
export function workerCheckEvidence(directory, files, editable, result, snapshot) {
  const check = result.verified?.find(item => !item.passed);
  if (!check || !check.outputPath) return;
  const diagnostic = result.diagnostic ?? "";
  const causes = [...new Set(diagnostic.split(/\r?\n/).map(line => line.trim()).filter(line =>
    /^(?:[A-Za-z][\w.]*(?:Error|Exception)(?: \[[^\]]+\])?:|Error:|Assertion failed\b|locator\.[A-Za-z]+:)/i.test(line)))];
  const sites = new Map();
  for (const match of diagnostic.matchAll(/(?:^|[\s(])((?:file:\/\/)?(?:[A-Za-z]:)?[^()\s]+?):(\d+)(?::\d+)?(?=[)\s]|$)/gm)) {
    let source = match[1];
    if (source.startsWith("file://")) {
      try { source = fileURLToPath(source); } catch { continue; }
    }
    const file = relative(directory, resolve(directory, source)).replaceAll("\\", "/");
    if (!Object.hasOwn(files, file) || typeof files[file] !== "string") continue;
    const role = editable.includes(file) ? "implementation" : "context";
    if (sites.has(role)) continue;
    // Reporter headers identify a test file or declaration, not the failed call.
    if (/^\s*(?:test at\s|[⚠✖]\s|# Interrupted while running:)/.test(diagnostic.slice(diagnostic.lastIndexOf("\n", match.index) + 1, match.index + 1))) continue;
    const line = Number(match[2]);
    const sourceLines = files[file].split(/\r?\n/);
    const text = sourceLines[line - 1];
    if (text === undefined) continue;
    const nearby = [];
    for (let n = Math.max(1, line - 2); n <= Math.min(sourceLines.length, line + 2); n++) {
      if (n === line || !sourceLines[n - 1].trim()) continue;
      const source = sourceLines[n - 1];
      nearby.push({line: n, text: source.slice(0, 160), ...(source.length > 160 && {excerpt: true})});
    }
    sites.set(role, {role, file, line, text: text.slice(0, 240), ...(text.length > 240 && {excerpt: true}),
      ...(nearby.length && {nearby})});
  }
  return {snapshot, check: check.name, outputPath: check.outputPath, outputBytes: check.outputBytes,
    stalled: check.stalled === true, causes: causes.slice(0, 3).map(line => line.slice(0, 240)), sites: [...sites.values()]};
}

async function check(directory, command, signal, label, outputDirectory, report) {
  const watchdog = failedTestWatchdog(command, undefined, directory);
  signal?.throwIfAborted();
  const started = performance.now();
  const outputPath = join(outputDirectory, "tool_" + randomUUID());
  const fd = openSync(outputPath, "wx+", 0o600);
  const windows = process.platform === "win32";
  let child, stop, failure, stopped, timer, forceTimer, stalled;
  try {
    child = spawn(command[0], command.slice(1), {
      cwd: directory, stdio: ["ignore", fd, fd], windowsHide: true, detached: !windows,
    });
    const closed = new Promise(resolve => {
      child.once("error", error => { failure = error; });
      child.once("close", (code, termination) => resolve({code, termination}));
    });
    const signalGroup = name => {
      try { process.kill(-child.pid, name); }
      catch (error) { if (error.code !== "ESRCH") failure = error; }
    };
    stop = () => {
      if (!child.pid || stopped) return;
      if (windows) {
        stopped = new Promise(resolve => {
          const killer = spawn("taskkill.exe", ["/pid", String(child.pid), "/t", "/f"],
            {windowsHide: true, stdio:"ignore"});
          killer.once("error", () => { child.kill(); resolve(); });
          killer.once("close", code => { if (code) child.kill(); resolve(); });
        });
      } else signalGroup("SIGKILL");
    };
    if (watchdog) timer = setInterval(() => {
      const size = fstatSync(fd).size;
      stalled = watchdog.inspect(size, () => checkExcerpt(fd, size), performance.now());
      if (!stalled) return;
      clearInterval(timer);
      if (!windows && watchdog.failedVerdict) {
        // Node's spec reporter flushes the assertion and stack on termination.
        // Give it the same short grace period as the native background supervisor.
        signalGroup("SIGTERM");
        forceTimer = setTimeout(stop, 3_000);
      } else stop();
    }, watchdog.pollMs);
    signal?.addEventListener("abort", stop, {once:true});
    if (signal?.aborted) stop();
    const {code, termination} = await closed;
    clearInterval(timer);
    clearTimeout(forceTimer);
    if (!windows && !signal?.aborted) stop(); // Release descendants left by a check that exited early.
    if (stopped) await stopped;
    const outputBytes = fstatSync(fd).size;
    const passed = !signal?.aborted && !stalled && !failure && code === 0;
    const status = signal?.aborted ? "cancelled" : stalled ?? failure?.message ?? (termination ? "signal " + termination : "exit " + code);
    const diagnostic = passed ? "" : [label + " failed (" + status + ").", checkExcerpt(fd, outputBytes),
      "Complete output (" + outputBytes + " bytes): " + outputPath].filter(Boolean).join("\n");
    const result = {passed, diagnostic, outputPath, outputBytes, ...(stalled && {stalled: true}), elapsedMs: Math.round(performance.now() - started)};
    report({phase:"check-output", reason:label, ...result});
    signal?.throwIfAborted();
    return result;
  } finally {
    clearInterval(timer);
    clearTimeout(forceTimer);
    if (stop) signal?.removeEventListener("abort", stop);
    closeSync(fd);
  }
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

class ProposalCutoff extends Error {
  constructor(reasoning, content, promptTokens) {
    super("Ollama reached its generation limit before completing the proposal.");
    this.reasoning = reasoning;
    this.content = content;
    this.promptTokens = promptTokens;
  }
}

async function readOllamaProposal(body, onTiming, receiptHome, onReceipt, decode = text => JSON.parse(text)) {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const limit = 1024 * 1024;
  let received = 0;
  let pending = "";
  let content = "";
  let finished = false;
  let reasoning = "";
  let cutoff = false;
  let promptTokens = 0;
  let transportComplete = false;
  let parsed = false;
  let finish;
  let invalid;
  const outputPath = receiptHome && join(receiptHome, "tool_" + randomUUID());
  const fd = outputPath ? openSync(outputPath, "wx", 0o600) : undefined;

  const accept = line => {
    if (!line.trim()) return;
    if (finished) throw new Error("Ollama sent data after completing the proposal.");
    const event = JSON.parse(line);
    if (event.error) throw new Error("Ollama: " + event.error);
    if (typeof event.message?.content === "string") content += event.message.content;
    if (typeof event.message?.thinking === "string") reasoning += event.message.thinking;
    if (event.done_reason === "length") cutoff = true;
    if (Number.isSafeInteger(event.prompt_eval_count) && event.prompt_eval_count > 0) promptTokens = event.prompt_eval_count;
    finished = event.done === true;
    if (finished) finish = event.done_reason;
    if (finished && onTiming) {
      const milliseconds = value => typeof value === "number" ? value / 1e6 : undefined;
      onTiming({ finish: event.done_reason, inputTokens: event.prompt_eval_count, outputTokens: event.eval_count,
        totalMs: milliseconds(event.total_duration), loadMs: milliseconds(event.load_duration),
        prefillMs: milliseconds(event.prompt_eval_duration), decodeMs: milliseconds(event.eval_duration) });
    }
  };
  try {
    for await (const bytes of body) {
      received += bytes.length;
      if (fd !== undefined) writeFileSync(fd, bytes);
      if (invalid) continue;
      if (received > limit) {
        invalid = new Error("Ollama proposal stream exceeds the response limit.");
        continue;
      }
      try {
        const lines = (pending + decoder.decode(bytes, { stream: true })).split("\n");
        pending = lines.pop();
        for (const line of lines) accept(line);
      } catch (error) {
        invalid = error;
      }
    }
    transportComplete = true;
    if (invalid) throw invalid;
    accept(pending + decoder.decode());
    if (!finished) throw new Error("Ollama disconnected before completing the proposal.");
    if (cutoff) throw new ProposalCutoff(reasoning, content, promptTokens);
    const value = decode(content, promptTokens);
    parsed = true;
    return value;
  } finally {
    if (fd !== undefined) {
      closeSync(fd);
      onReceipt?.({outputPath, outputBytes: received, transportComplete, streamComplete: transportComplete && finished,
        jsonComplete: parsed, finish: finish ?? (invalid ? "invalid" : "disconnected")});
    }
  }
}

// A schema prefix alone carries no file work. Keep ordinary reasoning recovery
// for that case. A file body can continue only as an uncommitted proposal.
function startedFile(content, paths) {
  const start = /^\s*\{\s*"files"\s*:\s*\[\s*\{\s*/.exec(content);
  if (!start) return false;
  let rest = content.slice(start[0].length);
  const path = /^"path"\s*:\s*("(?:[^"\\]|\\.)*")\s*,\s*/.exec(rest);
  if (path) {
    try { if (!paths.includes(JSON.parse(path[1]))) return false; }
    catch { return false; }
    rest = rest.slice(path[0].length);
  }
  return /^"content"\s*:\s*"/.test(rest) ||
    /^"edits"\s*:\s*\[\s*\{\s*"(?:oldString|newString)"\s*:\s*"/.test(rest);
}

class ProposalCursorError extends Error {}

function appendProposal(draft, cursor, fragment) {
  if (fragment.startsWith(draft)) return fragment;
  if (fragment.startsWith(cursor)) return draft + fragment.slice(cursor.length);
  throw new ProposalCursorError("The worker did not echo the exact proposal cursor.");
}

// Check whether appending can finish this JSON prefix. Only the original bytes
// are stored; the synthetic closers are used exclusively for this syntax test.
function extendableProposal(text) {
  const closing = [];
  let quoted = false, escaped = false, hex = 0;
  for (const char of text) {
    if (hex) {
      if (!/^[0-9a-f]$/i.test(char)) return false;
      hex--;
    } else if (escaped) {
      escaped = false;
      if (char === "u") hex = 4;
    } else if (quoted) {
      if (char === "\\") escaped = true;
      else if (char === '"') quoted = false;
    } else if (char === '"') quoted = true;
    else if (char === "{" || char === "[") closing.push(char === "{" ? "}" : "]");
    else if ((char === "}" || char === "]") && closing.pop() !== char) return false;
  }
  const endOfString = quoted ? (escaped ? "n" : "0".repeat(hex)) + '"' : "";
  const end = closing.reverse().join("");
  for (const value of ["", ':""', '""', '"key":""']) {
    try { JSON.parse(text + endOfString + value + end); return true; }
    catch { /* Try the next legal boundary of a path/content object. */ }
  }
  return false;
}

export async function ollamaProposal({ url, apiKey, model, think, thinkModeEnabled, thinkingPolicy, contextWindow = 12288, receiptHome, task, files, diagnostic, recovery, signal, onCutoff, onTiming, onReceipt }) {
  if (!Number.isSafeInteger(contextWindow) || contextWindow < 1) throw new Error("Invalid effective Ollama worker context for " + model);
  const encodeFiles = Object.entries(files).map(([path, text]) => ({ path, text }));
  const scopedRepair = !!recovery?.latestCheck?.snapshot && recovery.latestCheck.snapshot === recovery.currentCandidate;
  const pathSchema = { type: "string", enum: task.files };
  const completeFile = { type: "object", additionalProperties: false, required: ["path", "content"],
    properties: { path: pathSchema, content: { type: "string" } } };
  const editedFile = { type: "object", additionalProperties: false, required: ["path", "edits"],
    properties: { path: pathSchema, edits: { type: "array", minItems: 1, items: {
      type: "object", additionalProperties: false, required: ["oldString", "newString"],
      properties: { oldString: { type: "string", minLength: 1 }, newString: { type: "string" } },
    } } } };
  const payload = {
    model,
    stream: true, think: think === null ? undefined : think ?? (/^(?:gemma4|qwen3(?:\.5)?):/i.test(model) ? false : undefined), truncate: false, shift: false,
    options: { temperature: 0, num_ctx: contextWindow, num_predict: Math.min(3072, Math.max(1, Math.floor(contextWindow / 4))) },
    format: {
      type: "object", additionalProperties: false, required: ["files"],
      properties: { files: { type: "array", minItems: 1, items: scopedRepair ? { anyOf: [editedFile, completeFile] } : completeFile } },
    },
    messages: [{
      role: "system",
      content: scopedRepair
        ? "Repair the latest failing check on this candidate. Return JSON with a files array. For a localized change use {path,edits:[{oldString,newString}]}; copy a unique exact oldString from the current file. Edits run in order. A complete {path,content} is available for a new file or a necessary rewrite. Use only allowed paths and preserve other behavior."
        : "Implement the requested code change. Return JSON with a files array of {path,content} for files you change. Use exactly the allowed paths. Each content is the complete file. Context-only files cannot be edited. Preserve unrelated behavior.",
    }, {
      role: "user",
      content: JSON.stringify({ request: task.request, allowedPaths: task.files, files: encodeFiles, previousFailure: diagnostic, recovery }),
    }],
  };
  const original = payload.messages;
  const selectedThinking = payload.think;
  const estimate = value => Math.ceil(Buffer.byteLength(JSON.stringify(value)) * 1.3 / 4);
  const inputTokens = estimate(original) + estimate(payload.format);
  const context = payload.options.num_ctx;
  const margin = Math.min(2048, Math.floor(context / 8));
  const baseline = payload.options.num_predict;
  let prior;
  let previousInput = 0;
  let actionOnly = false;
  let draft = "";
  let retryCursor = false;
  let previousSize = inputTokens;
  for (;;) {
    signal?.throwIfAborted();
    payload.messages = original;
    const enabled = !thinkModeEnabled || thinkModeEnabled();
    payload.think = enabled ? selectedThinking : selectedThinking == null ? undefined : false;
    if (!enabled) prior = undefined;
    if (prior) payload.messages = [...original, { role: "assistant", thinking: prior.reasoning, content: prior.content },
      { role: "user", content: "Conclude the previous reasoning briefly. Reconstruct any unfinished draft and return one complete proposal using only the allowed files." }];
    if (actionOnly) payload.messages = [...original, { role: "user",
      content: "The previous response reached its output limit. Return one complete JSON proposal for the allowed files now." }];
    const tail = draft && Array.from(draft.slice(-1202)).slice(-1200).join("");
    const cursor = tail && Array.from(tail).slice(-128).join("");
    if (draft) {
      // A full-object grammar would force a second opening brace. Restore
      // the JSON boundary locally after matching the raw continuation cursor.
      delete payload.format;
      payload.messages = [...original, { role: "assistant", content: tail }, { role: "user", content:
        "Continue the JSON proposal already recorded through UTF-8 byte " + Buffer.byteLength(draft) +
        ". The preceding message is its stored tail. Echo the exact cursor below, then append only new JSON characters. " +
        "Finish the same files array. Preserve JSON escaping. No markdown or explanation. Exact cursor follows:\n" + cursor }];
      if (retryCursor && thinkingPolicy) payload.think = false;
    }
    const added = Math.max(0, estimate(payload.messages) - estimate(original));
    const currentSize = draft ? estimate(payload.messages) : inputTokens + added;
    const needed = draft ? Math.max(currentSize, previousInput + Math.max(0, currentSize - previousSize))
      : Math.max(previousInput, inputTokens) + added;
    const headroom = context - needed - margin;
    if (prior && headroom < baseline) {
      // The full prior reasoning cannot fit without displacing the branch inputs.
      thinkingPolicy.exhausted = true;
      prior = undefined;
      actionOnly = true;
      onCutoff?.("continuation-exceeds-context");
      continue;
    }
    if (headroom < baseline) {
      throw new Error("Worker context cannot fit the original branch inputs and a complete proposal reserve: " +
        context + " context, " + Math.max(previousInput, inputTokens) + " input, " + baseline + " output, " + margin + " margin.");
    }
    const adaptive = thinkingPolicy && payload.think === true && !thinkingPolicy.exhausted;
    if (thinkingPolicy?.exhausted) payload.think = false;
    payload.options.num_predict = adaptive ? Math.max(baseline, Math.min(4096, headroom)) : baseline;
    if (draft) onCutoff?.("continue-proposal");
    else if (prior) onCutoff?.("continue-thinking");
    previousSize = currentSize;
    const response = await openOllamaStream(ollamaEndpoint(url, "chat"), apiKey, JSON.stringify(payload), signal);
    if (response.statusCode < 200 || response.statusCode >= 300) {
      response.destroy();
      throw new Error("Ollama returned HTTP " + response.statusCode);
    }
    try {
      return await readOllamaProposal(response, onTiming, receiptHome, onReceipt, draft ? (fragment, promptTokens) => {
        const joined = appendProposal(draft, cursor, fragment);
        try { return JSON.parse(joined); }
        catch (error) {
          if (extendableProposal(joined)) throw new ProposalCutoff("", fragment, promptTokens);
          throw error;
        }
      } : undefined);
    } catch (error) {
      signal?.throwIfAborted();
      if (draft) {
        if (!(error instanceof ProposalCutoff) && !(error instanceof ProposalCursorError)) throw error;
        if (error instanceof ProposalCutoff) {
          previousInput = error.promptTokens;
          let joined;
          try { joined = appendProposal(draft, cursor, error.content); }
          catch { /* A missing cursor gets one explicit retry at this same offset. */ }
          if (joined && joined.length > draft.length && extendableProposal(joined)) {
            draft = joined;
            retryCursor = false;
            continue;
          }
        }
        if (retryCursor) throw new Error("Worker proposal made no progress at UTF-8 byte " + Buffer.byteLength(draft) + ". No files were applied.");
        retryCursor = true;
        onCutoff?.("retry-proposal-cursor");
        continue;
      }
      if (error instanceof ProposalCutoff && startedFile(error.content, task.files) && extendableProposal(error.content)) {
        draft = error.content;
        previousInput = error.promptTokens;
        prior = undefined;
        actionOnly = false;
        continue;
      }
      if (!adaptive || !(error instanceof ProposalCutoff) || !(error.reasoning.trim() || error.content.trim())) throw error;
      previousInput = error.promptTokens;
      if (!thinkingPolicy.continued) {
        thinkingPolicy.continued = true;
        prior = error;
      } else {
        thinkingPolicy.exhausted = true;
        prior = undefined;
        actionOnly = true;
        onCutoff?.("complete-proposal");
      }
    }
  }
}

function validateProposal(proposal, paths, files, scopedRepair) {
  if (!Array.isArray(proposal?.files) || !proposal.files.length) {
    throw new Error("Return a files array with at least one complete file proposal.");
  }
  const seen = new Set();
  return proposal.files.map(file => {
    if (typeof file?.path !== "string") throw new Error("Each proposed file needs a path string.");
    const path = JSON.stringify(file.path.slice(0, 120));
    if (!paths.includes(file.path)) {
      throw new Error(`Proposed path ${path} is outside this branch. Allowed paths: ${paths.join(", ")}.`);
    }
    if (seen.has(file.path)) throw new Error(`Proposed path ${path} appears more than once.`);
    seen.add(file.path);
    let content = file.content;
    if (Object.hasOwn(file, "edits")) {
      content = files[file.path];
      if (!scopedRepair || Object.hasOwn(file, "content") || !Array.isArray(file.edits) || !file.edits.length || typeof content !== "string") {
        throw new Error(`Use exact edits only on an existing checked candidate in ${path}, or supply its complete content.`);
      }
      for (const edit of file.edits) {
        if (typeof edit?.oldString !== "string" || !edit.oldString || typeof edit.newString !== "string")
          throw new Error(`Each edit to ${path} needs a nonempty oldString and a newString.`);
        const at = content.indexOf(edit.oldString);
        if (at < 0 || at !== content.lastIndexOf(edit.oldString))
          throw new Error(`Edit anchor in ${path} ${at < 0 ? "was missing" : "matches multiple locations"}. Use a unique exact span from the current candidate.`);
        content = content.slice(0, at) + edit.newString + content.slice(at + edit.oldString.length);
      }
    }
    if (typeof content !== "string" || content.includes("\0") || Buffer.byteLength(content) > 32768) {
      throw new Error(`Provide complete text for ${path} as a string of at most 32 KiB without NUL bytes.`);
    }
    return { path: file.path, content };
  });
}

export async function runParallelRepair({
  directory, scratchHome, receiptHome, branches, checks, providerID, model, escalation,
  plans = {}, contracts = {}, integrationBranch, url, apiKey, signal,
  propose = ollamaProposal, installed = () => installedGemmaTiers(url, apiKey), report = () => {},
  route = gemmaTiers.map(entry => entry.id), thinkingOptions = {}, thinkModeEnabled = () => {
    try { return JSON.parse(readFileSync(process.env.SOVEREIGN_AUTO_SWITCH_FILE, "utf8"))?.thinkMode === true; }
    catch { return false; }
  }, modelContexts, retained, protectChangedScopes = false, retain = () => {}, verifyInputs,
}) {
  if (!Array.isArray(branches) || branches.length < 2 || branches.length > 3) {
    throw new Error("Provide two or three independent branches");
  }
  if (!retained && (providerID !== "ollama" || !model)) {
    throw new Error("Parallel verification requires a selected Ollama model");
  }
  if (!approvedCommand(checks?.gate) || !approvedCommand(checks?.behavior)) {
    throw new Error("Configure approved integration gate and behavior checks");
  }

  const claimed = new Set();
  const normalized = new Set();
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
      const key = file.toLowerCase();
      if ([...normalized].some(path => path === key || path.startsWith(key + "/") || key.startsWith(path + "/"))) {
        throw new Error("Branch file scopes overlap: " + file);
      }
      claimed.add(file);
      normalized.add(key);
    }
  }

  for (const [name, command] of Object.entries(contracts)) {
    if (!names.has(name) || !approvedCommand(command)) {
      throw new Error("Each contract check must be an approved command for a configured branch: " + name);
    }
  }
  if (integrationBranch && !names.has(integrationBranch)) throw new Error("Unknown integration repair branch");

  const ready = new Map();
  for (const saved of retained ?? []) {
    const branch = branches.find(branch => branch.name === saved.branch);
    if (!branch || ready.has(saved.branch) || typeof saved.model !== "string") {
      throw new Error("Invalid retained parallel branch");
    }
    validateProposal({files: saved.files}, branch.files);
    for (const file of saved.files) {
      if (textFile(directory, file.path) !== file.before) {
        return {status: "workspace-changed", path: file.path};
      }
    }
    ready.set(saved.branch, saved);
  }
  const parentScopes = new Set();
  const parentPaths = new Set();

  const outputDirectory = receiptHome ?? mkdtempSync(join(scratchHome, "parallel-checks-"));
  mkdirSync(outputDirectory, {recursive: true, mode: 0o700});
  const scratch = mkdtempSync(join(scratchHome, "parallel-"));
  const worktrees = [];
  const snapshot = () => {
    const index = join(scratch, "index");
    const env = { GIT_INDEX_FILE: index };
    try {
      git(directory, ["read-tree", "HEAD"], { env });
      git(directory, ["add", "-u", "--", "."], { env });
      if (parentPaths.size) {
        const untracked = [...parentPaths].filter(file => textFile(directory, file) !== null);
        if (untracked.length) git(directory, ["add", "--", ...untracked], { env });
      }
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
    await verifyInputs?.(directory);
    for (const branch of branches) {
      const changed = !retained && protectChangedScopes &&
        git(directory, ["status", "--porcelain", "--untracked-files=all", "--", ...branch.files]).length > 0;
      if (changed || (retained && !ready.has(branch.name))) {
        parentScopes.add(branch.name);
        for (const path of branch.files) parentPaths.add(path);
      }
    }
    const original = snapshot();
    const originalFiles = new Map();
    for (const path of claimed) {
      if (!parentPaths.has(path) &&
          git(directory, ["status", "--porcelain", "--untracked-files=all", "--", path]).length) {
        throw new Error("Parallel editing requires a clean checkout of the claimed path: " + path);
      }
      const tracked = git(directory, ["ls-files", "--", path]).length > 0;
      if (!tracked && !parentPaths.has(path) && existsSync(join(directory, path))) {
        throw new Error("Untracked file already exists: " + path);
      }
      originalFiles.set(path, textFile(directory, path));
    }
    const base = git(directory, ["-c", "user.name=Sovereign", "-c", "user.email=sovereign@localhost",
      "commit-tree", original, "-p", "HEAD", "-m", "Parallel verification snapshot"]).toString().trim();
    const work = branches.map((branch, index) => ({ branch, path: addWorktree("branch-" + index, base) }));
    const combined = addWorktree("integration", base);
    await Promise.all([...work.map(item => item.path), combined].map(path => verifyInputs?.(path)));
    const fingerprint = path => [
      git(path, ["write-tree"]).toString(),
      git(path, ["diff", "--no-ext-diff", "--binary", "--"]),
      git(path, ["ls-files", "--others", "--exclude-standard", "-z"]).toString(),
    ];
    const same = ([index, diff, untracked], [nextIndex, nextDiff, nextUntracked]) =>
      index === nextIndex && diff.equals(nextDiff) && untracked === nextUntracked;
    const mutationDiagnostic = (before, after, result, description) => {
      const prior = new Set(before[2].split("\0").filter(Boolean));
      const current = new Set(after[2].split("\0").filter(Boolean));
      const added = [...current].filter(file => !prior.has(file));
      const removed = [...prior].filter(file => !current.has(file));
      return [description, added.length && "Untracked paths created: " + JSON.stringify(added),
        removed.length && "Untracked paths removed: " + JSON.stringify(removed),
        result.diagnostic || "Check exited successfully. Complete output (" + result.outputBytes + " bytes): " + result.outputPath,
      ].filter(Boolean).join("\n");
    };
    const finishedWorkers = new Map();
    const branchThinking = new Map();
    const verifyBranch = async (path, name) => {
      const verified = [];
      const before = fingerprint(path);
      for (const [label, command] of [["contract", contracts[name]], ["behavior", plans[name]]]) {
        if (!command) continue;
        const result = await check(path, command, signal, 'Branch "' + name + '" ' + label + " check", outputDirectory, report);
        const after = fingerprint(path);
        if (!same(before, after)) {
          return { passed: false, modified: true, diagnostic: mutationDiagnostic(before, after, result, "A branch check modified the candidate.") };
        }
        verified.push({name:label, command, passed:result.passed, ...(result.stalled && {stalled:true}), outputPath:result.outputPath, outputBytes:result.outputBytes});
        if (!result.passed) return {...result, verified};
      }
      return { passed: true, diagnostic: "", verified };
    };
    const runBranch = async ({ branch, path, startingModel = model, priorFailure = "",
      verify = () => verifyBranch(path, branch.name) }) => {
      const allowed = [...new Set([...branch.files, ...branch.context])];
      const files = Object.fromEntries(allowed.map(file => [file, textFile(path, file)]));
      if (JSON.stringify(files).length > 24000) throw new Error("Branch context exceeds 24,000 characters: " + branch.name);
      const plan = {branch, contract: contracts[branch.name], behavior: plans[branch.name], integration: checks};
      const planRevision = createHash("sha256").update(JSON.stringify(plan)).digest("hex");
      const encodedPlan = JSON.stringify(plan);
      const planForRetry = encodedPlan.length <= 6000 ? plan : {
        source: "sovereign.verify.json", branch: branch.name, revision: planRevision,
      };
      const history = new Map();
      const candidateTree = () => {
        const index = join(scratch, "attempt-" + branches.indexOf(branch));
        const env = {GIT_INDEX_FILE: index};
        try {
          git(path, ["read-tree", git(path, ["write-tree"]).toString().trim()], {env});
          git(path, ["add", "-u", "--", "."], {env});
          const present = branch.files.filter(file => existsSync(join(path, file)));
          if (present.length) git(path, ["add", "--", ...present], {env});
          return git(path, ["write-tree"], {env}).toString().trim();
        } finally {
          rmSync(index, {force: true});
        }
      };
      let candidate = candidateTree();
      let tier = route.indexOf(startingModel);
      let current = startingModel;
      let recovering = false;
      let verificationFailure = priorFailure;
      let diagnostic = priorFailure;
      let latestCheck;
      const completedFailures = new Map();
      const checkEvidence = () => {
        if (!latestCheck) return;
        const previousCompletedCheck = latestCheck.stalled && completedFailures.get(latestCheck.check);
        return {latestCheck, ...(previousCompletedCheck && {previousCompletedCheck})};
      };
      for (let attempt = 0; ; attempt++) {
        signal?.throwIfAborted();
        report({ branch: branch.name, phase: "attempt", model: current, attempt: attempt + 1 });
        let reason = "verification";
        let errorDetail;
        let verified = [];
        try {
          const scopedRepair = !!latestCheck && latestCheck.snapshot === candidate;
          const recovery = diagnostic ? {
            plan: planForRetry, planRevision, originalCheckpoint: original, currentCandidate: candidate,
            scope: branch.files, attempts: [...history.values()].map(row => {
              const sameCheck = scopedRepair && row.snapshot === candidate && row.reason === "verification" &&
                row.checks.some(check => check.outputPath === latestCheck.outputPath);
              return {...row, ...(sameCheck && { diagnostic: "See previousFailure, latestCheck and its full output receipt." }), stale: row.snapshot !== candidate};
            }),
            ...checkEvidence(), workerFindings: [...finishedWorkers.values()],
            nextAction: scopedRepair ? "Correct the cause shown in latestCheck at the current checkpoint. Use an exact edit for a local repair." : diagnostic.slice(-1200),
          } : undefined;
          const setting = Object.hasOwn(thinkingOptions, current) ? thinkingOptions[current] :
            (/^(?:gemma4|qwen3(?:\.5)?):/i.test(current) ? true : undefined);
          const think = setting == null ? setting : recovering && thinkModeEnabled() ? setting : false;
          const key = JSON.stringify([branch.name, current]);
          const adaptive = !Object.hasOwn(thinkingOptions, current) && think === true;
          if (adaptive && !branchThinking.has(key)) branchThinking.set(key, { continued: false, exhausted: false });
          const proposal = validateProposal(await propose({ url, apiKey, model: current, think, thinkModeEnabled,
            contextWindow: modelContexts ? (modelContexts[current] ?? NaN) : undefined,
            receiptHome: outputDirectory, thinkingPolicy: adaptive ? branchThinking.get(key) : undefined,
            onReceipt: receipt => report({ phase: "proposal-output", branch: branch.name, model: current, snapshot: candidate, ...receipt }),
            onTiming: timing => report({ phase: "generation-timing", branch: branch.name, model: current, timing }),
            onCutoff: reason => report({ phase: "proposal-cutoff", reason, branch: branch.name, model: current, snapshot: candidate }),
            task: branch, files, diagnostic, recovery, signal }), branch.files, files, scopedRepair);
          signal?.throwIfAborted();
          if (scopedRepair && candidateTree() !== candidate) {
            return { branch: branch.name, model: current, diagnostic: "The checked worker candidate changed while the proposal was being generated. No repair was applied.", ...checkEvidence() };
          }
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
              git(path, ["add", "--intent-to-add", "--", item.path]);
            }
            candidate = candidateTree();
            const status = await verify();
            verified = status.verified ?? [];
            signal?.throwIfAborted();
            if (status.passed) {
              for (const file of branch.files) textFile(path, file);
              git(path, ["add", "--", ...branch.files]);
              const patch = git(path, ["diff", "--cached", "--binary", "HEAD", "--", ...branch.files]);
              if (patch.length) {
                const finding = {branch: branch.name, model: current, snapshot: candidate, checks: verified};
                finishedWorkers.set(branch.name, finding);
                report({ ...finding, phase: "passed", attempt: attempt + 1 });
                const retainedFiles = branch.files.flatMap(file => {
                  const before = originalFiles.get(file);
                  const content = textFile(path, file);
                  return content === null || content === before ? [] : [{path: file, before, content}];
                });
                return { branch: branch.name, model: current, patch, files: retainedFiles };
              }
              verificationFailure = "The approved check passed, but the worker made no changes.";
            } else {
              verificationFailure = status.diagnostic;
              if (!status.modified) {
                for (const item of verified) if (item.passed) completedFailures.delete(item.name);
                const record = workerCheckEvidence(path, files, branch.files, status, candidate);
                if (record) {
                  if (!record.stalled && (record.causes.length || record.sites.length)) completedFailures.set(record.check, record);
                  latestCheck = record;
                }
              }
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
        const receipt = {snapshot: candidate, model: current, reason, checks: verified, diagnostic: diagnostic.slice(0, 1400)};
        history.set(JSON.stringify(receipt), receipt);
        report({ branch: branch.name, phase: "failed", attempt: attempt + 1, ...receipt, error: errorDetail });
        if (!recovering) {
          recovering = true;
          continue;
        }
        const available = tier < 0 || !escalationEnabled(escalation) ? new Set() : await installed();
        const next = tier < 0 ? undefined : route.slice(tier + 1).find(id => available.has(id));
        if (!next || !escalationEnabled(escalation)) return { branch: branch.name, model: current, diagnostic, ...checkEvidence() };
        current = next;
        tier = route.indexOf(next);
        recovering = false;
      }
    };
    const checkRetained = async ({branch, path}) => {
      const saved = ready.get(branch.name);
      if (saved) {
        for (const file of saved.files) {
          const target = join(path, file.path);
          mkdirSync(dirname(target), {recursive: true});
          writeFileSync(target, file.content);
          git(path, ["add", "--intent-to-add", "--", file.path]);
        }
      }
      const result = await verifyBranch(path, branch.name);
      signal?.throwIfAborted();
      if (!result.passed) return {branch: branch.name, model: saved?.model, diagnostic: result.diagnostic};
      if (saved) git(path, ["add", "--", ...saved.files.map(file => file.path)]);
      const patch = git(path, ["diff", "--cached", "--binary", "HEAD", "--", ...branch.files]);
      report({phase: saved ? "reused" : "parent-verified", branch: branch.name, model: saved?.model, passed: true});
      return {branch: branch.name, model: saved?.model, patch};
    };
    const results = await Promise.all(work.map(item =>
      (retained || parentScopes.has(item.branch.name) ? checkRetained(item) : runBranch(item))
        .catch(error => ({branch: item.branch.name, error: error.message}))));
    signal?.throwIfAborted();
    if (results.some(result => !result.patch)) {
      if (!retained) {
        retain(results.filter(result => result.patch?.length && result.files?.length)
          .map(({branch, model, files}) => ({branch, model, files})));
      }
      return {status: "branch-failed", branches: results.map(({patch, files, ...result}) => result)};
    }
    for (const {patch} of results) {
      if (patch.length) git(combined, ["apply", "--index", "--binary", "-"], {input: patch});
    }
    const verifyIntegration = async () => {
      const before = fingerprint(combined);
      for (const [name, command] of Object.entries({ gate: checks.gate, behavior: checks.behavior })) {
        const result = await check(combined, command, signal, `Integration ${name} check`, outputDirectory, report);
        signal?.throwIfAborted();
        const after = fingerprint(combined);
        if (!same(before, after)) {
          const diagnostic = mutationDiagnostic(before, after, result, "An integration check modified the candidate or its index.");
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
      if (retained || index < 0 || parentScopes.has(integrationBranch) || initial.modified) {
        return { status: "integration-failed", check: initial.check, diagnostic: initial.diagnostic };
      }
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
    await verifyInputs?.(combined);
    await verifyInputs?.(directory);
    signal?.throwIfAborted();
    if (snapshot() !== original) return { status: "workspace-changed" };
    for (const path of claimed) {
      if (textFile(directory, path) !== originalFiles.get(path)) {
        return { status: "workspace-changed", path };
      }
    }
    const patch = git(combined, ["diff", "--cached", "--binary", base, "--"]);
    if (!patch.length) return {status: "workspace-changed", diagnostic: "The checked workspace has no new isolated changes to apply."};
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
