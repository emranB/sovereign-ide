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

// Both the host runner and the confined verifier stream both output channels
// to a private regular file. Inspect with positioned reads to preserve its offset.
export function observeFailedTest(command, directory, fd, stop) {
  const observer = failedTestWatchdog(command, undefined, directory);
  if (!observer) return;
  const timer = setInterval(() => {
    const size = fstatSync(fd).size;
    const reason = observer.inspect(size, () => checkExcerpt(fd, size), performance.now());
    if (!reason) return;
    clearInterval(timer);
    stop(reason, observer.failedVerdict);
  }, observer.pollMs);
  return () => clearInterval(timer);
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
    timer = observeFailedTest(command, directory, fd, (reason, failedVerdict) => {
      stalled = reason;
      if (!windows && failedVerdict) {
        // Node's spec reporter flushes the assertion and stack on termination.
        // Give it the same short grace period as the native background supervisor.
        signalGroup("SIGTERM");
        forceTimer = setTimeout(stop, 3_000);
      } else stop();
    });
    signal?.addEventListener("abort", stop, {once:true});
    if (signal?.aborted) stop();
    const {code, termination} = await closed;
    timer?.();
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
    timer?.();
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
  const outputPath = typeof receiptHome === "function" ? receiptHome() : receiptHome && join(receiptHome, "tool_" + randomUUID());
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

export function checkedRepairLine(recovery, files, paths) {
  const check = recovery?.latestCheck;
  const contract = check?.contract;
  const site = contract?.sites?.[0];
  if (!check?.snapshot || check.snapshot !== recovery.currentCandidate || !site ||
      !paths.includes(site.file) || !Number.isSafeInteger(site.line) || site.line < 1 || typeof files[site.file] !== "string") return;
  const lines = files[site.file].split("\n");
  const original = lines[site.line - 1]?.replace(/\r$/, "");
  if (original === undefined || original.length > 480) return;
  const rejected = recovery.rejectedEdit;
  const parser = !!contract.parser && original === contract.parser.source;
  const ambiguous = !contract.endOfInput && rejected?.reason === "matches multiple locations" && rejected.path === site.file &&
    !rejected.excerpt && typeof rejected.oldString === "string" && !/[\r\n]/.test(rejected.oldString) &&
    rejected.oldString.trim().length > 0 && rejected.oldString.trim() === original.trim() && site.text === original.trim();
  if (!parser && !ambiguous) return;
  return {kind:parser ? "parser" : "ambiguous edit", path:site.file, line:site.line, original,
    ...(parser && {caret:contract.parser.caret}), failure:contract.failure,
    before:lines.slice(Math.max(0,site.line-5),site.line-1), after:lines.slice(site.line,site.line+4)};
}

export function checkedRepairTarget(recovery, files, paths) {
  const latest = recovery?.latestCheck;
  const end = latest?.contract?.endOfInput;
  if (!end) {
    const line = checkedRepairLine(recovery, files, paths);
    if (line) return line;
    const contract = latest?.contract;
    if (recovery?.focusPublicCheck && latest?.snapshot === recovery.currentCandidate &&
        contract?.sites?.length && contract.sites.every(site => !paths.includes(site.file)) &&
        (contract.page || /(?:expected:|actual:|Expected values to be)/i.test(contract.failure))) {
      const sources = paths.filter(name => typeof files[name] === "string").map(name => ({path:name,lines:files[name].split("\n")}));
      const size = sources.reduce((sum,s) => sum + Buffer.byteLength(files[s.path]),0);
      if (sources.length && size <= 24000 && sources.every(s => s.lines.length <= 600)) {
        const publicLines = contract.sites.flatMap(site => {
          const ref = files[site.file];
          if (typeof ref !== "string" || !Number.isSafeInteger(site.line)) return [];
          const rows = ref.split("\n");
          const start = Math.max(0,site.line-3);
          return [{path:site.file,startLine:start+1,lines:rows.slice(start,site.line+1).map(s=>s.slice(0,320))}];
        });
        const literals = [...new Set(contract.sites.flatMap(site => [...site.text.matchAll(/["']([^"'\n]{3,80})["']/g)]
          .map(m=>m[1].replace(/\/$/,"")).filter(s=>s.length>=3 && /[\w]/.test(s))))];
        const matches = sources.flatMap(s => s.lines.map((text,i) => ({path:s.path,line:i+1,
          literals:literals.filter(value=>text.toLowerCase().includes(value.toLowerCase()))})))
          .filter(row=>row.literals.length).sort((a,b)=>b.literals.length-a.literals.length).slice(0,10);
        return {kind:"public source selection",sources,publicLines,matches,contract};
      }
    }
    const rejected = recovery?.rejectedEdit;
    const source = files[rejected?.path];
    if (!latest?.snapshot || latest.snapshot !== recovery.currentCandidate || !paths.includes(rejected?.path) ||
        rejected.reason !== "was missing" || !rejected.references?.length || typeof source !== "string" ||
        !source.length || Buffer.byteLength(source) > 20000) return;
    const lines = source.split("\n");
    if (lines.length > 600) return;
    return {kind:"source selection", path:rejected.path, lines, contract:latest.contract,
      rejectedReference:rejected.references, failure:latest.diagnostic?.slice(0,600)};
  }
  if (!latest.snapshot || latest.snapshot !== recovery.currentCandidate || !paths.includes(end.file) ||
      typeof files[end.file] !== "string" || !Number.isSafeInteger(end.line)) return;
  const rows = files[end.file].split("\n");
  if (end.line < rows.length - 1 || end.line > rows.length + 1) return;
  const first = Math.max(0, rows.length - 18);
  const original = rows.slice(first).join("\n");
  if (original.length > 4096) return;
  return {kind:"end of input", path:end.file, startLine:first + 1, endLine:rows.length,
    original, before:rows.slice(Math.max(0, first - 4), first), failure:latest.contract.failure};
}

async function buildAcceptancePlan({payload, task, sources, url, apiKey, signal, beforeRequest, receiptHome, onReceipt, onTiming}) {
  const refs = sources.filter(row => row.role === "read-only reference" && typeof row.text === "string" && row.text.length)
  if (!refs.some(row => /\.[cm]?[jt]sx?$/.test(row.path))) return []
  const fields = {source:{type:"string",enum:refs.map(row=>row.path)},line:{type:"integer",minimum:1},observable:{type:"string"},
    design:{type:"string"},target:{type:"string",enum:task.files}}
  const request = {...payload, options:{...payload.options,num_predict:Math.min(1100,Math.floor(payload.options.num_ctx/8))},
    format:{type:"object",required:["criteria"],additionalProperties:false,properties:{criteria:{type:"array",minItems:1,maxItems:10,
      items:{type:"object",required:Object.keys(fields),additionalProperties:false,properties:fields}}}},
    messages:[{role:"system",content:"Write a concise implementation plan for this branch before changing code. For each distinct public acceptance criterion, cite its source file and line, state the observable result a check should see, select the editable target file, and describe the concrete implementation mechanism that will satisfy it. Account for interactions among operations and for required public interfaces. Include only criteria belonging to this branch. Keep each design specific and independently checkable."},
      {role:"user",content:JSON.stringify({request:task.request,allowedPaths:task.files,editable:sources.filter(row=>task.files.includes(row.path)),
        publicReferences:refs.map(row=>({path:row.path,lines:row.text.split("\n").map((line,i)=>[i+1,line])}))})}]};
  const body = JSON.stringify(request);
  if (Math.ceil(Buffer.byteLength(body)*1.3/4)+request.options.num_predict+Math.min(2048,Math.floor(request.options.num_ctx/8))>request.options.num_ctx) return [];
  await beforeRequest?.(body,"acceptance-plan");
  const response = await openOllamaStream(ollamaEndpoint(url,"chat"),apiKey,body,signal);
  if (response.statusCode < 200 || response.statusCode >= 300) { response.destroy(); throw new Error("Ollama returned HTTP "+response.statusCode); }
  let value;
  try { value=await readOllamaProposal(response,onTiming,receiptHome,row=>onReceipt?.({...row,purpose:"acceptance-plan"})); }
  catch(error) { if(error instanceof ProposalCutoff || error instanceof SyntaxError) return []; throw error; }
  if (!Array.isArray(value?.criteria)) return [];
  return value.criteria.slice(0,10).flatMap(row=>{
    const reference=refs.find(source=>source.path===row?.source);
    if (!reference || !task.files.includes(row.target) || !Number.isSafeInteger(row.line) || row.line<1 ||
        typeof row.observable!=="string" || typeof row.design!=="string") return [];
    const line=reference.text.split("\n")[row.line-1];
    if (line === undefined) return [];
    return [{source:reference.path,line:row.line,observable:row.observable.slice(0,400),design:row.design.slice(0,600),
      target:row.target,evidence:line.trim().slice(0,500)}];
  });
}

export async function reviewVerifiedAlternative(options, evidence, purpose) {
  const {
    url,
    apiKey,
    model,
    think,
    thinkModeEnabled,
    contextWindow,
    receiptHome,
    signal,
    onTiming,
    onReceipt,
    beforeRequest
  } = options;
  const request = {
    model,
    stream: true,
    think: thinkModeEnabled && !thinkModeEnabled() ? false : think,
    truncate: false,
    shift: false,
    options: { temperature: 0, num_ctx: contextWindow, num_predict: 180 },
    format: {
      type: "object",
      additionalProperties: false,
      required: ["reason", "keepCandidate"],
      properties: { reason: { type: "string" }, keepCandidate: { type: "boolean" } }
    },
    messages: [
      {
        role: "system",
        content:
          purpose === "integration-operation-review"
            ? "Review two scoped implementations against the observed native error. The paths show which calls the source can execute under each guard, assuming earlier calls return. Inspect the actual receiver, choices of arguments, fallback and verification outcomes. Select the proposed checkpoint only if it preserves each intended result and corrects the failing operation. The project checks will run again."
            : "Act as the worker reviewing a private checkpoint for the stated task. First read the requested storage semantics. Compare the two actual verification outcomes, including failures logged by the application. Choose the implementation that better preserves successful operations under that requirement. Keep the proposed checkpoint only if its behavior and change are supported by those observations. Public and integration verification will run again."
      },
      { role: "user", content: JSON.stringify(evidence) }
    ]
  };
  const body = JSON.stringify(request);
  await beforeRequest?.(body, purpose);
  const response = await openOllamaStream(ollamaEndpoint(url, "chat"), apiKey, body, signal);
  if (response.statusCode < 200 || response.statusCode >= 300) {
    response.destroy();
    throw new Error("Ollama returned HTTP " + response.statusCode);
  }
  return await readOllamaProposal(response, onTiming, receiptHome, (r) => onReceipt?.({ ...r, purpose }));
}

export async function ollamaProposal({ url, apiKey, model, think, thinkModeEnabled, thinkingPolicy, contextWindow = 12288, receiptHome, task, files, diagnostic, recovery, initialEdits = false, diagnoses, acceptance, independent, statement, previousStatement, actionCheck, integrationIssue, signal, onCutoff, onTiming, onReceipt, beforeRequest }) {
  if (!Number.isSafeInteger(contextWindow) || contextWindow < 1) throw new Error("Invalid effective Ollama worker context for " + model);
  const encodeFiles = Object.entries(files).map(([path, text]) =>
    ({ path, role: task.files.includes(path) ? "editable source" : "read-only reference", text }));
  const scopedRepair = !!recovery?.latestCheck?.snapshot && recovery.latestCheck.snapshot === recovery.currentCandidate;
  const parserLine = checkedRepairTarget(recovery, files, task.files);
  const tail = parserLine?.kind === "end of input";
  const publicSelection = parserLine?.kind === "public source selection";
  const selection = publicSelection || parserLine?.kind === "source selection";
  const selections = selection ? (publicSelection ? parserLine.sources : [parserLine]) : [];
  const maxLines = selection && Math.max(...selections.map(s=>s.lines.length));
  const selectLine = selection && {type:"integer",minimum:1,maximum:maxLines};
  const region = selection && {type:"object",additionalProperties:false,required:["startLine","lineCount","replacementText"],
    properties:{startLine:selectLine,lineCount:{type:"integer",minimum:1,maximum:Math.min(48,maxLines)},replacementText:{type:"string"}}};
  const lineRepair = parserLine && (publicSelection
    ? {type:"object",additionalProperties:false,required:["path","regions"],properties:{path:{type:"string",enum:selections.map(s=>s.path)},
      regions:{type:"array",minItems:1,maxItems:6,items:region}}}
    : selection
    ? {type:"object", additionalProperties:false, required:["path","startLine","lineCount","replacementText"],
      properties:{path:{type:"string",enum:selections.map(s=>s.path)},startLine:selectLine,
        lineCount:{type:"integer",minimum:1,maximum:Math.min(48,maxLines)},replacementText:{type:"string"}}}
    : tail
    ? {type:"object", additionalProperties:false, required:["path","startLine","endLine","replacementText"],
      properties:{path:{type:"string",enum:[parserLine.path]},startLine:{type:"integer",enum:[parserLine.startLine]},
        endLine:{type:"integer",enum:[parserLine.endLine]},replacementText:{type:"string"}}}
    : {type:"object", additionalProperties:false, required:["path","line","replacementLine"],
      properties:{path:{type:"string",enum:[parserLine.path]},line:{type:"integer",enum:[parserLine.line]},replacementLine:{type:"string"}}});
  const rewrite = scopedRepair && recovery?.rejectedEdit?.reason === "was missing" ? recovery.rejectedEdit.path : undefined;
  const editable = task.files.filter(file => file !== rewrite && typeof files[file] === "string");
  const pathSchema = { type: "string", enum: task.files };
  const completeFile = { type: "object", additionalProperties: false, required: ["path", "content"],
    properties: { path: pathSchema, content: { type: "string" } } };
  const editedFile = { type: "object", additionalProperties: false, required: ["path", "edits"],
    properties: { path: {type: "string", enum: editable}, edits: { type: "array", minItems: 1, items: {
      type: "object", additionalProperties: false, required: ["oldString", "newString"],
      properties: { oldString: { type: "string", minLength: 1 }, newString: { type: "string" } },
    } } } };
  const payload = {
    model,
    stream: true, think: think === null ? undefined : think ?? (/^(?:(?:gemma4|qwen3(?:\.5)?):|nemotron-nano:9b-v2(?:-|$))/i.test(model) ? false : undefined), truncate: false, shift: false,
    options: { temperature: 0, num_ctx: contextWindow, num_predict: Math.min(3072, Math.max(1, Math.floor(contextWindow / 4))) },
    format: {
      type: "object", additionalProperties: false, required: ["files"],
      properties: { files: { type: "array", minItems: 1, items: lineRepair ?? ((scopedRepair || initialEdits) && editable.length ? { anyOf: [editedFile, completeFile] } : completeFile) } },
    },
    messages: [{
      role: "system",
      content: publicSelection ? "Implement the correction for the observed public behavior, using the current editable files. The diagnosis is a hypothesis to check against the source and the requirements. Return a files array with {path,regions:[{startLine,lineCount,replacementText}]} for each changed file. Select the actual cause, including related initialization, reads or writes as needed. For each region use the original numbered source, up to 48 existing lines. Regions in the same file must be disjoint. Preserve passing behavior. A formatting-only change cannot repair a failing behavior check." :
        selection ? "Your previous edit copied text from a read-only reference. " +
        "Select a relevant region in the numbered editable source. Return {path,startLine,lineCount,replacementText} in the files array for each file you change. Source lines are numbered from 1. lineCount is the number of existing lines to replace, up to 48. Keep other source intact and omit display numbers in replacementText." :
        tail ? "The runtime reached the end of the checked file with incomplete syntax. Return its corrected final source region as {path,startLine,endLine,replacementText} in the files array. The preceding lines are read-only context. Earlier checks identify behavior to preserve as you repair this region." :
        parserLine ? (parserLine.kind === "parser" ? "The runtime parser rejected a line in the current candidate." :
        "Your proposed edit matched multiple lines. The failing public check identified the occurrence shown here.") +
        " Return a files array with exactly its path, line number and the complete corrected replacementLine. Preserve indentation and intended behavior. The surrounding lines show context. Do not include a display prefix, backticks or other lines." : scopedRepair
        ? "Repair the latest failing check on this candidate. Return JSON with a files array. For a localized change use {path,edits:[{oldString,newString}]}; copy a unique exact oldString from the current file. Edits run in order. A complete {path,content} is available for a new file or a necessary rewrite. Use only allowed paths and preserve other behavior." +
          " Public check inputs describe expected behavior. Draw edit anchors from the named editable source." +
          (rewrite ? " The previous anchor was absent. To change " + JSON.stringify(rewrite) + " now, supply the complete corrected file based on its current text." : "")
        : initialEdits && editable.length
          ? "Implement the requested change within the editable source. Return a files array. Prefer {path,edits:[{oldString,newString}]} for changes to existing code. Copy a unique exact oldString from that editable file. Keep existing working code around each change. For a new file or a necessary rewrite use {path,content} with its complete source. Read-only references define the expected behavior."
          : "Implement the requested code change. Return JSON with a files array of {path,content} for files you change. Use exactly the allowed paths. Each content is the complete file. Context-only files cannot be edited. Preserve unrelated behavior.",
    }, {
      role: "user",
      content: JSON.stringify(publicSelection ? {request:task.request,allowedPaths:selections.map(s=>s.path),editableSources:selections.map(s=>({path:s.path,lines:s.lines.map((text,i)=>[i+1,text])})),
          publicLines:parserLine.publicLines,contract:parserLine.contract,requirements:encodeFiles.filter(f=>/\.(?:md|rst|txt)$/i.test(f.path)).slice(0,3).map(f=>({path:f.path,text:f.text?.slice(0,4000)})),previousChecks:recovery.previousChecks,
          passedRequirements:recovery.passedRequirements,previousFailure:diagnostic.slice(-600),currentCandidate:recovery.currentCandidate}
        : parserLine ? {request:task.request, allowedPaths:[parserLine.path], [selection ? "editableSource" : tail ? "sourceTail" : parserLine.kind === "parser" ? "parserLine" : "checkedLine"]:selection
          ? {path:parserLine.path, lines:parserLine.lines.map((text,i) => [i+1,text]), contract:parserLine.contract, failure:parserLine.failure} : parserLine,
        previousFailure:diagnostic.slice(-600), previousChecks:recovery.previousChecks, currentCandidate:recovery.currentCandidate}
        : { request: task.request, allowedPaths: task.files, files: encodeFiles, previousFailure: diagnostic, recovery }),
    }],
  };
  if (independent) {
    payload.messages = [
      {role:"system",content:"Develop a fresh implementation of the requested behavior from the original project files and public requirements. Build your own design for all required behavior. The observed checks come from a separate unpublished attempt. Use those observations to verify that your new design covers each constraint, including interactions among operations. Preserve required interfaces and behavior already demonstrated by passing checks. Return the complete content of every editable file your implementation changes."},
      {role:"user",content:JSON.stringify({request:task.request,allowedPaths:task.files,files:encodeFiles,priorAttempt:independent})},
    ];
    payload.format.properties.files.items=completeFile;
  }
  if (integrationIssue) {
    const targets=[...new Set(integrationIssue.sites.map(s=>s.file).filter(f=>editable.includes(f)))];
    if (!targets.length) throw new Error("No owned implementation frame for the integration failure.");
    const windows=integrationIssue.sites.filter(s=>targets.includes(s.file)).map(s=>({file:s.file,lines:files[s.file].split("\n")
      .map((text,i)=>[i+1,text]).filter(([n])=>n>=s.line-12 && n<=s.line+7)}));
    const row={type:"object",additionalProperties:false,required:["oldString","newString"],properties:{
      oldString:{type:"string",minLength:1},newString:{type:"string"}}};
    payload.format.properties.files.maxItems=targets.length;
    payload.format.properties.files.items={type:"object",additionalProperties:false,required:["path","edits"],
      properties:{path:{type:"string",enum:targets},edits:{type:"array",minItems:1,maxItems:3,items:row}}};
    payload.messages=[{role:"system",content:"Repair the observed integration failure in your previously verified source. Inspect the actual input to the failing operation and the statements that compute it. Return the smallest exact oldString/newString change that corrects the cause. Preserve existing successful checks."},
      {role:"user",content:JSON.stringify({request:task.request,observed:integrationIssue,checkedSource:windows})}];
    const group=integrationIssue.sites.find(s=>s.adjacentCalls && targets.includes(s.file));
    if(group){
      payload.format.properties.files.maxItems=1;
      payload.format.properties.files.items.properties.path.enum=[group.file];
      payload.format.properties.files.items.properties.edits.maxItems=1;
      row.properties.oldString={type:"string",enum:[group.adjacentCalls.text]};
      payload.messages=[{role:"system",content:"Rewrite the selected group of statements to correct the observed runtime failure. Trace which of its conditions can run on a single invocation. Preserve the different results required by the surrounding source. The original statement group is the exact edit anchor; supply the complete corrected group."},
        {role:"user",content:JSON.stringify({observed:{code:group.code,meaning:group.meaning,site:group.line},path:group.file,
          originalGroup:group.adjacentCalls,context:windows.find(w=>w.file===group.file)?.lines})}];
    }
  }
  if (acceptance && !acceptance.criteria && !scopedRepair && !independent && !integrationIssue) {
    if (thinkModeEnabled && !thinkModeEnabled()) payload.think=false;
    acceptance.criteria=await buildAcceptancePlan({payload,task,sources:encodeFiles,url,apiKey,signal,beforeRequest,receiptHome,onTiming,onReceipt});
  }
  if (acceptance?.criteria?.length && (!parserLine || publicSelection)) {
    const user=JSON.parse(payload.messages[1].content);
    user.acceptancePlan=independent ? acceptance.criteria.map(({design,...criterion})=>criterion) : acceptance.criteria;
    payload.messages[1].content=JSON.stringify(user);
    if (!scopedRepair && !independent) payload.messages[0].content+=" Implement the checkable changes in your acceptance plan. Review the resulting interactions against all supplied public inputs before returning the proposal.";
  }
  if (publicSelection && diagnoses && !statement) {
    const rejected=(recovery.previousChecks??[]).filter(row=>row.regression).slice(-2)
      .map(({failure,regression,rejectedChanges})=>({failure,regression,rejectedChanges}));
    const key=createHash("sha256").update(JSON.stringify([model,recovery.currentCandidate,recovery.latestCheck.command,recovery.latestCheck.contract.failure,rejected])).digest("hex");
    const editContext=JSON.parse(payload.messages[1].content);
    if (!Object.hasOwn(diagnoses,key)) {
      const brief={request:task.request,requirements:editContext.requirements,check:recovery.latestCheck.command,observed:parserLine.contract,
        failingPublicCall:parserLine.contract.sites.at(-1),
        checkedSource:editContext.editableSources,publicCheck:encodeFiles.filter(f=>parserLine.publicLines.some(row=>row.path===f.path)).map(f=>({path:f.path,text:f.text.slice(0,6500)})),
        earlierChecks:recovery.previousChecks,passedRequirements:recovery.passedRequirements,acceptancePlan:editContext.acceptancePlan,
        rejectedRevisions:rejected};
      const report={...payload,options:{...payload.options,num_predict:Math.min(560,Math.floor(contextWindow/8))},
        format:{type:"object",additionalProperties:false,required:["expected","observed","cause","changes"],properties:{
          expected:{type:"string"},observed:{type:"string"},cause:{type:"string"},
          changes:{type:"array",minItems:1,maxItems:5,items:{type:"object",additionalProperties:false,required:["path","line","change"],
            properties:{path:{type:"string",enum:selections.map(s=>s.path)},line:{type:"integer",minimum:1,maximum:maxLines},change:{type:"string"}}}}}},
        messages:[{role:"system",content:"Write a brief engineering diagnosis of this failed public check. Identify the specific operation at failingPublicCall and its expected and observed behavior. Distinguish earlier successful steps from the failed operation. Compare available runtime observations with the values the public check requested. Follow the data through the checked implementation and preceding operations. Give a source-supported cause and the changes needed at their actual file and line, including related definitions or calls. Check the enclosing function and imports of any logged runtime error. Account for rejected revisions and choose a different correction where a proposed mechanism failed. Return the structured diagnosis only."},
          {role:"user",content:JSON.stringify(brief)}]};
      if (thinkModeEnabled && !thinkModeEnabled()) report.think=false;
      const body=JSON.stringify(report);
      await beforeRequest?.(body,"diagnosis");
      const response=await openOllamaStream(ollamaEndpoint(url,"chat"),apiKey,body,signal);
      if(response.statusCode<200 || response.statusCode>=300){response.destroy();throw new Error("Ollama returned HTTP "+response.statusCode);}
      let value;
      try { value=await readOllamaProposal(response,onTiming,receiptHome,r=>onReceipt?.({...r,purpose:"diagnosis"})); }
      catch(error){ if(!(error instanceof ProposalCutoff))throw error; }
      const locations=Array.isArray(value?.changes) ? value.changes.filter(row=>selections.some(s=>s.path===row?.path && Number.isSafeInteger(row.line) &&
        row.line>=1 && row.line<=s.lines.length) && typeof row.change==="string").slice(0,5) : [];
      diagnoses[key]=locations.length && ["expected","observed","cause"].every(k=>typeof value[k]==="string") ? {
        expected:value.expected.slice(0,400),observed:value.observed.slice(0,400),cause:value.cause.slice(0,780),
        changes:locations.map(r=>({path:r.path,line:r.line,change:r.change.slice(0,400)}))} : null;
    }
    editContext.diagnosis=diagnoses[key];
    payload.messages[1].content=JSON.stringify(editContext);
  }
  if (statement) {
    const module=files[statement.file];
    const {progress,...observed}=recovery.latestCheck.contract;
    const masked=module.slice(0,statement.start)+"/* replacement statement(s) */"+module.slice(statement.end);
    const replacement={type:"object",additionalProperties:false,required:["body","imports"],properties:{body:{type:"string"},imports:{type:"array",maxItems:3,items:{type:"string"}}}};
    const action=statement.refactor;
    if (action) {
      const select={...payload,options:{...payload.options,num_predict:80},format:{type:"object",additionalProperties:false,required:["strategy"],
        properties:{strategy:{type:"string",enum:[action.id,"write-replacement"]}}},
        messages:[{role:"system",content:action.callback ?
          "Choose whether to use this private candidate. Compare the original check failure with the actual result of running the same check on the proposed changes. Review the shared binding, callback and public interface. Select the action if supported by the evidence. Choose write-replacement if the operation should remain independent or the behavior is still wrong." :
          "Choose how to repair the checked source. Compare the reported runtime error to the exact code action preview. Select the code action if its import and replacement solve that error while preserving the original operation. Select write-replacement if the proposed transformation is unsuitable."},
          {role:"user",content:JSON.stringify({check:recovery.latestCheck.command,observed:action.callback ?
            {failure:observed.failure,setup:observed.setup,factory:observed.ignoredLocalPromises}:recovery.latestCheck.contract.runtime,selectedStatement:statement.previousStatement,
            ...(previousStatement && {rejectedProposal:{failure:previousStatement.failure,body:previousStatement.body.slice(0,4000)}}),
            ...(actionCheck && {verifiedAlternative:actionCheck}),
            action:{id:action.id,description:action.description,add:action.importText,replace:action.before,with:action.after,
              ...(action.callback && {callback:{file:statement.file,line:action.callback.line,insertBefore:action.callback.anchor,insert:action.callback.insert,reads:action.callback.shared}})}})}]};
      if (action.callback && actionCheck) {
        select.options.num_predict=160;
        select.format={type:"object",additionalProperties:false,required:["reason","keepCandidate"],properties:{
          reason:{type:"string"},keepCandidate:{type:"boolean"}}};
        select.messages=[{role:"system",content:"Choose a private checkpoint for further testing. Keep the candidate if it improves the observed check and preserves the public interface. Reject it if you identify a concrete incompatibility or lost checked behavior. This decision authorizes further verification only. Publication is gated separately by the rest of the public checks."},
          {role:"user",content:JSON.stringify({question:"Should this checked candidate be retained for the remaining verification?",approvedCheck:actionCheck.command,
            previousCheckpoint:{verdict:"FAIL",observed:observed.failure},
            proposedCheckpoint:{verdict:actionCheck.exit===0?"PASS":"FAIL",processExit:actionCheck.exit,...(actionCheck.exit!==0 && {failure:actionCheck.diagnostic}),
              change:[{before:action.before,after:action.after},{insertBefore:action.callback.anchor,statement:action.callback.insert}],
              sharedBindings:action.callback.shared,unchangedPublicFactory:statement.signature},receipt:actionCheck.outputPath})}];
      }
      if (thinkModeEnabled && !thinkModeEnabled()) select.think=false;
      const body=JSON.stringify(select);
      await beforeRequest?.(body,"select-code-action");
      const response=await openOllamaStream(ollamaEndpoint(url,"chat"),apiKey,body,signal);
      if (response.statusCode<200 || response.statusCode>=300) { response.destroy(); throw new Error("Ollama returned HTTP "+response.statusCode); }
      let choice;
      try { choice=await readOllamaProposal(response,onTiming,receiptHome,row=>onReceipt?.({...row,purpose:"select-code-action"})); }
      catch(error) { if (!(error instanceof SyntaxError||error instanceof ProposalCutoff)) throw error; }
      if (action.callback && actionCheck ? choice?.keepCandidate===true : choice?.strategy===action.id) return {codeAction:action.id};
    }
    payload.format=replacement;
    payload.messages=[{role:"system",content:"Repair the missing statement in this scoped module to satisfy the public check. Its previous implementation produced the reported discrepancy. Replace the gap with one or more complete statements. Preserve the surrounding statements and their existing interactions; account for the actual data observed by the public verifier. Use the values and APIs available in the actual module scope. If a new module import is necessary, return complete import declarations separately. Preserve the checked requirements. Return the body and imports."},
      {role:"user",content:JSON.stringify({request:task.request,check:recovery.latestCheck.command,observed,criteria:acceptance?.criteria,
        selectedFunction:{file:statement.file,name:statement.name,signature:statement.signature,from:statement.from,to:statement.to,previousStatement:statement.previousStatement},
        ...(previousStatement && {rejectedProposal:{failure:previousStatement.failure,body:previousStatement.body.slice(0,4000),instruction:"This proposed replacement failed verification. Use the existing declarations shown in the unchanged surrounding module and correct this proposal before retrying."}}),
        project:encodeFiles.map(f=>({...f,text:f.path===statement.file?masked:f.text}))})}];
  }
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
    const body = JSON.stringify(payload);
    await beforeRequest?.(body,statement ? "checked-statement" : independent ? "independent-proposal" : "proposal");
    const response = await openOllamaStream(ollamaEndpoint(url, "chat"), apiKey, body, signal);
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

export class RejectedAnchor extends Error {
  constructor(path, index, anchor, reason, references = []) {
    const origin = references.length ? " That exact text occurs in read-only reference " +
      references.map(site => JSON.stringify(site.path) + " at line " + site.line).join(", ") + "." : "";
    super(`Edit anchor in ${JSON.stringify(path)} ${reason}.${origin} Choose a different unique exact span from the supplied file, or return its complete corrected content.`);
    this.rejectedEdit = {path, index, reason, oldString: anchor.slice(0, 512),
      ...(references.length && { references }), ...(anchor.length > 512 && {excerpt: true}),
      sha256: createHash("sha256").update(anchor).digest("hex")};
  }
}

export function validateProposal(proposal, paths, files, scopedRepair, rejectedEdit, parserLine, initialEdits = false) {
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
    if (parserLine?.kind === "source selection" || parserLine?.kind === "public source selection") {
      const selected = parserLine.kind === "source selection" ? parserLine : parserLine.sources.find(s => s.path === file.path);
      const multi = parserLine.kind === "public source selection";
      const keys = multi ? ["path","regions"] : ["path","startLine","lineCount","replacementText"];
      if (!scopedRepair || !selected || file.path !== selected.path || files[file.path] !== selected.lines.join("\n") ||
          Object.keys(file).some(key=>!keys.includes(key))) throw new Error("The selected source or its required fields do not match this checked candidate.");
      const regions=multi ? file.regions : [file];
      if (!Array.isArray(regions) || !regions.length || regions.length>6) throw new Error("Select one through six disjoint source regions.");
      const rows=[...selected.lines];
      const crlf=files[file.path].includes("\r\n") && !/(?<!\r)\n/.test(files[file.path]);
      let next=rows.length+1;
      for(const row of [...regions].sort((a,b)=>(b?.startLine??0)-(a?.startLine??0))){
        const {startLine,lineCount,replacementText}=row??{};
        const endLine=startLine+lineCount-1;
        if (!Number.isSafeInteger(startLine) || !Number.isSafeInteger(lineCount) || startLine<1 || lineCount<1 ||
            lineCount>48 || endLine>=next || typeof replacementText!=="string" || replacementText.includes("\0") || replacementText.length>8192 ||
            (multi && Object.keys(row).some(k=>!["startLine","lineCount","replacementText"].includes(k))))
          throw new Error("Select disjoint existing source lines using a startLine and a lineCount from 1 through 48.");
        const replacement=crlf ? replacementText.replace(/\r?\n/g,"\r\n").replace(/\r?$/,endLine<selected.lines.length ? "\r":"") : replacementText;
        rows.splice(startLine-1,lineCount,...(replacementText?[replacement]:[]));
        next=startLine;
      }
      content=rows.join("\n");
    } else if (parserLine?.kind === "end of input" || Object.hasOwn(file, "replacementText")) {
      if (!scopedRepair || parserLine?.kind !== "end of input" || file.path !== parserLine.path ||
          file.startLine !== parserLine.startLine || file.endLine !== parserLine.endLine || typeof file.replacementText !== "string" ||
          file.replacementText.includes("\0") || file.replacementText.length > 8192 ||
          Object.keys(file).some(key => !["path","startLine","endLine","replacementText"].includes(key))) {
        throw new Error("Return replacementText for exactly the current checked source region.");
      }
      const rows = files[file.path].split("\n");
      if (rows.length !== file.endLine || rows.slice(file.startLine - 1).join("\n") !== parserLine.original)
        throw new Error("The checked source region has changed.");
      const replacement = files[file.path].includes("\r\n") && !/(?<!\r)\n/.test(files[file.path])
        ? file.replacementText.replace(/\r?\n/g, "\r\n") : file.replacementText;
      content = [...rows.slice(0, file.startLine - 1), replacement].join("\n");
    } else if (parserLine || Object.hasOwn(file, "replacementLine")) {
      if (!scopedRepair || !parserLine || file.path !== parserLine.path || file.line !== parserLine.line ||
          typeof file.replacementLine !== "string" || /[\r\n\0]/.test(file.replacementLine) || file.replacementLine.length > 4096 ||
          Object.hasOwn(file,"content") || Object.hasOwn(file,"edits")) throw new Error("Return one replacement line at the checked source location.");
      const lines = files[file.path].split("\n");
      const old = lines[file.line - 1];
      if (old === undefined || old.replace(/\r$/, "") !== parserLine.original) throw new Error("The checked source line has changed.");
      lines[file.line - 1] = file.replacementLine + (old.endsWith("\r") ? "\r" : "");
      content = lines.join("\n");
    }
    if (Object.hasOwn(file, "edits")) {
      if (scopedRepair && rejectedEdit?.reason === "was missing" && rejectedEdit.path === file.path)
        throw new Error(`A previous anchor was absent in ${path}. Supply its complete corrected content from the current file.`);
      content = files[file.path];
      if (!(scopedRepair || initialEdits) || Object.hasOwn(file, "content") || !Array.isArray(file.edits) || !file.edits.length || typeof content !== "string") {
        throw new Error(`Use exact edits only on an existing checked candidate in ${path}, or supply its complete content.`);
      }
      for (const [index, edit] of file.edits.entries()) {
        if (typeof edit?.oldString !== "string" || !edit.oldString || typeof edit.newString !== "string")
          throw new Error(`Each edit to ${path} needs a nonempty oldString and a newString.`);
        const at = content.indexOf(edit.oldString);
        if (at < 0 || at !== content.lastIndexOf(edit.oldString)) {
          const references = [];
          if (at < 0) {
            for (const [name, text] of Object.entries(files)) {
              if (paths.includes(name) || typeof text !== "string") continue;
              const match = text.indexOf(edit.oldString);
              if (match >= 0) references.push({path:name, line:text.slice(0, match).split("\n").length});
              if (references.length === 2) break;
            }
          }
          throw new RejectedAnchor(file.path, index, edit.oldString, at < 0 ? "was missing" : "matches multiple locations", references);
        }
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
            (/^(?:(?:gemma4|qwen3(?:\.5)?):|nemotron-nano:9b-v2(?:-|$))/i.test(current) ? true : undefined);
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
            task: branch, files, diagnostic, recovery, signal }), branch.files, files, scopedRepair, recovery?.rejectedEdit,
            checkedRepairTarget(recovery, files, branch.files));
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

export async function reviewPublicRecord({
  review,
  model,
  url,
  apiKey,
  contextWindow,
  think,
  signal,
  beforeRequest,
  receiptHome,
  onReceipt
}) {
  const { kind, file, context, before, after, fields, requirements, relatedReturns, collection } = review;
  const prompt =
    kind === "input-type"
      ? "Select the implementation that enforces the input type in the public operation. A non-string JSON number may be converted into a valid-looking string. Compare the two examples, valid and invalid, to the public input type and following validation. Cite the relevant requirement line and select the exact expression to use."
      : collection
        ? "Select a consistent public representation for the same resource across these operations. Read the public shape, actual record insertion and other result expressions. When creating a collection member and returning it, choose the complete declared public record if it satisfies all specified result guarantees. Keep a separate reduced representation when prescribed by an explicit acknowledgement, visibility boundary or limited response schema. Do not infer exclusivity from a minimum guarantee or from an unrelated input constraint. Never return fields beyond the public record. Cite the public line and choose the exact expression."
        : "Select the result expression for the public operation. Identify the declared public record and compare the successful results of related creation, collection and update operations. For operations returning a resource, use a consistent record representation including its documented fields. An operation promising a response with certain properties guarantees those properties; only or exactly specifies an exclusive projection. Preserve a distinct acknowledgement, summary or limited/nonpublic result when the requirements specify one. Never expose a field outside the public declaration. Cite the relevant requirement line and select the exact expression to use.";
  const lines = requirements
    .split("\n")
    .map((text, i) => ({ line: i + 1, text }))
    .filter((row) => row.text.trim());
  const behavior =
    kind === "input-type"
      ? {
          probe: "evaluate the two shown normalization expressions",
          inputs: [
            { type: "string", value: " x ", current: "x", proposed: "x" },
            { type: "number", value: 7, current: "7", proposed: "" }
          ]
        }
      : { declaredPublicKeys: fields, currentResult: before, alternativeResult: after };
  const body = JSON.stringify({
    model,
    stream: true,
    think: think === null ? undefined : think,
    options: { temperature: 0, num_ctx: contextWindow, num_predict: 420 },
    format: {
      type: "object",
      additionalProperties: false,
      required: ["requirementLine", "reason", "selectedExpression"],
      properties: {
        requirementLine: { type: "integer", enum: lines.map((r) => r.line) },
        reason: { type: "string" },
        selectedExpression: { type: "string", enum: [before, after] }
      }
    },
    messages: [
      { role: "system", content: prompt },
      {
        role: "user",
        content: JSON.stringify({
          kind,
          publicRequirements: lines,
          comparison: behavior,
          checkedSource: { file, context, relatedReturns, collection },
          current: before,
          proposed: after
        })
      }
    ]
  });
  if (
    Math.ceil((Buffer.byteLength(body) * 1.3) / 4) + 420 + Math.min(2048, Math.floor(contextWindow / 8)) >
    contextWindow
  )
    return { selected: false, reason: "context limit" };
  await beforeRequest(body, "public-record-review");
  const response = await openOllamaStream(ollamaEndpoint(url, "chat"), apiKey, body, signal);
  if (response.statusCode < 200 || response.statusCode >= 300) {
    response.destroy();
    throw new Error("Ollama returned HTTP " + response.statusCode);
  }
  let choice;
  try {
    choice = await readOllamaProposal(response, undefined, receiptHome, (row) =>
      onReceipt?.({ ...row, purpose: "public-record-review" })
    );
  } catch (error) {
    if (error instanceof SyntaxError || error instanceof ProposalCutoff)
      return { selected: false, reason: "incomplete review" };
    throw error;
  }
  const line = lines.find((row) => row.line === choice?.requirementLine);
  return {
    selected: !!line && choice?.selectedExpression === after,
    requirement: line,
    reason: String(choice?.reason ?? "").slice(0, 800)
  };
}
