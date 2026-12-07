import { approvedCommand, escalationEnabled, gemmaTiers, installedGemmaTiers, ollamaAuthorization, ollamaEndpoint, runParallelRepair } from "./parallel.mjs";
import { execFile, execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";

const marker = "[Sovereign verification]";
const handoffResult = "[Sovereign handoff result]";
const recoveryStrategies = ["diagnostic", "requirements", "direct"];

function assistantEvidence(messages, userMessageID) {
  const boundary = userMessageID ? messages.findIndex(message => message.info?.id === userMessageID) : -1;
  const turns = messages.slice(boundary + 1);
  const latestUser = turns.findLastIndex(message => message.info?.role === "user");
  const replies = turns.slice(latestUser + 1).filter(message => message.info?.role === "assistant");
  const parts = replies.flatMap(message => message.parts ?? []);
  const last = replies.at(-1);
  const lastParts = last?.parts ?? [];
  const error = last?.info?.error;
  return {
    reasoningOnly: lastParts.some(part => part.type === "reasoning") &&
      !lastParts.some(part => part.type === "tool" || (part.type === "text" && !part.ignored && part.text?.trim())),
    length: last?.info?.finish === "length",
    aborted: error?.name === "MessageAbortedError",
    providerFailure: error?.data?.isRetryable === true || error?.name === "ProviderAuthError",
    actions: parts.filter(part => part.type === "tool").slice(-8).map(part => JSON.stringify([
      part.tool, part.state?.input, part.state?.status,
    ])),
  };
}

function repeatedActions(history) {
  return history.length >= 3 && history.slice(-3).every(value => value === history.at(-1)) ||
    history.length >= 4 && history.at(-1) === history.at(-3) && history.at(-2) === history.at(-4);
}

const defaultChecks = { gate: ["npm", "run", "build"], behavior: ["npm", "test"] };

export async function SovereignVerify({ client, directory }, options = {}) {
  const stateHome = process.env.XDG_STATE_HOME;
  if (process.env.SOVEREIGN_VERIFY !== "1" || !stateHome || !existsSync("/.dockerenv")) return {};
  const persistent = options.persistent === true;
  const { gate, behavior } = options.checks ?? defaultChecks;
  if (!approvedCommand(gate) || !approvedCommand(behavior)) {
    throw new Error("Verification requires gate and behavior commands as executable and argument arrays");
  }

  const git = (args, opts = {}) => execFileSync("git", args, {
    cwd: directory, timeout: 15_000, maxBuffer: 16 * 1024 * 1024, encoding: "utf8", ...opts,
  });
  if (git(["rev-parse", "--show-toplevel"]).trim() !== directory) {
    throw new Error("Verification must run at the disposable Git worktree root");
  }
  mkdirSync(stateHome, { recursive: true });
  const scratch = mkdtempSync(join(stateHome, "sovereign-index-"));
  const journal = join(stateHome, "sovereign-verification.jsonl");
  const record = (sessionID, status, detail) => {
    appendFileSync(journal, JSON.stringify({ sessionID, status, ...detail, at: new Date().toISOString() }) + "\n", { mode: 0o600 });
  };

  function snapshot() {
    const index = join(scratch, "index");
    const env = { ...process.env, GIT_INDEX_FILE: index };
    try {
      git(["read-tree", "HEAD"], { env });
      git(["add", "--all", "--", "."], { env });
      return git(["write-tree"], { env }).trim();
    } finally {
      rmSync(index, { force: true });
    }
  }

  function difference(from, to) {
    return git(["diff", "--no-ext-diff", "--binary", "--full-index", from, to], { encoding: "buffer" });
  }

  function behaviorFeedback(from, to, diagnostic) {
    const lines = diagnostic.split("\n");
    const marker = /^(?:FAIL\s|not ok\b)/i;
    const first = lines.findIndex(line => marker.test(line.trim()));
    const next = first < 0 ? -1 : lines.findIndex((line, index) => index > first && marker.test(line.trim()));
    const focus = first < 0 ? diagnostic : lines.slice(first, next < 0 ? undefined : next).join("\n").trim();
    const changed = git(["diff", "--name-only", "-z", from, to]).split("\0").filter(Boolean);
    const mentioned = changed.filter(path => diagnostic.includes(path));
    const excerpt = git(["diff", "--no-ext-diff", "--no-color", "--unified=2", from, to, "--", ...mentioned])
      .slice(0, 2600);
    return {
      diagnostic: focus,
      context: "The patch was retained. Address this failing behavior first and preserve the documented contract." +
        (excerpt ? "\nCurrent diff excerpt:\n" + excerpt : ""),
    };
  }

  function checkCommand([executable, ...args], signal) {
    return new Promise(resolve => {
      execFile(executable, args, { cwd: directory, timeout: persistent ? (options.checkTimeoutMs ?? 0) : 30_000, maxBuffer: 128 * 1024, signal },
        (error, stdout, stderr) => {
          const raw = stderr.trim() || stdout.trim() || error?.message || "";
          const diagnostic = raw.split("\n").filter(line => line.trim() && !line.includes("node:internal"))
            .slice(0, 18).join("\n").slice(0, 1600).replaceAll(directory, ".");
          resolve({ ok: !error, diagnostic, command: [executable, ...args].join(" ") });
        });
    });
  }

  // The opt-in owns an exclusive disposable checkout. Serialize initialization and
  // verification so separate UI requests cannot interleave checkpoint operations.
  let active;
  let starting;
  let pending = Promise.resolve();
  const schedule = action => {
    const run = pending.then(action);
    pending = run.catch(() => {});
    return run;
  };
  const finish = (state, status) => {
    if (state.finished) return;
    state.finished = true;
    state.abort?.abort();
    if (active === state) active = undefined;
    if (starting === state) starting = undefined;
    record(state.sessionID, status, persistent ? {
      model: state.model?.modelID, checkpoint: state.checkpoint,
    } : undefined);
    if (state.parent) {
      void client.session.promptAsync({
        path: { id: state.parent },
        body: { noReply: true, parts: [{ type: "text",
          text: handoffResult + (status === "passed"
            ? ` ${state.tierName}'s changes passed the approved checks and are in the checkout.`
            : ` ${state.tierName} finished without verified changes. Status: ${status}`),
        }] },
      }, { throwOnError: true }).then(
        () => record(state.parent, "handoff-returned"),
        () => record(state.parent, "handoff-notification-error"),
      ).then(
        () => unload(state.model.modelID),
      ).catch(
        () => record(state.parent, "handoff-unload-error"),
      );
    }
  };

  async function escalationTier(state) {
    if (state.model?.providerID !== "ollama" || !escalationEnabled(options.escalation)) return;
    const tier = gemmaTiers.findIndex(entry => entry.id === state.model.modelID);
    if (tier < 0 || tier === gemmaTiers.length - 1) return;
    const available = await installedGemmaTiers(options.ollamaURL, options.ollamaApiKey);
    if (persistent && !available.has(state.model.modelID)) {
      throw new Error("The active model was missing from the Ollama inventory.");
    }
    return gemmaTiers.slice(tier + 1).find(entry => available.has(entry.id));
  }

  async function unload(model) {
    const response = await fetch(ollamaEndpoint(options.ollamaURL, "generate"), {
      method: "POST",
      redirect: "error",
      headers: { ...ollamaAuthorization(options.ollamaApiKey), "Content-Type": "application/json" },
      body: JSON.stringify({ model, keep_alive: 0 }),
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) throw new Error("Could not unload Ollama model " + model);
  }

  async function escalate(state, tier) {
    const from = state.sessionID;
    await unload(state.model.modelID);
    const child = await client.session.create({
      body: { parentID: from, title: "Sovereign repair with " + tier.name },
    }, { throwOnError: true });
    if (!child.data?.id) throw new Error("Kilo did not return a child session");
    state.parent ??= from;
    state.sessionID = child.data.id;
    state.model = { providerID: "ollama", modelID: tier.id };
    state.tierName = tier.name;
    state.previousFailure = undefined;
    state.repairs = 0;
    record(from, "handoff");
  }

  const gemma = model => model?.providerID === "ollama" &&
    gemmaTiers.some(entry => entry.id === model.modelID);

  async function turnEvidence(state) {
    if (typeof client.session.messages !== "function") return {};
    try {
      const result = await client.session.messages({ path: { id: state.sessionID } });
      return assistantEvidence(result.data ?? [], state.messageID);
    } catch {
      return {};
    }
  }

  async function verifyPersistent(state) {
    const candidate = snapshot();
    const noEdit = candidate === state.lastCandidate;
    const evidence = await turnEvidence(state);
    if (active !== state) return;
    if (evidence.aborted) return finish(state, "cancelled");
    if (evidence.providerFailure) return finish(state, "provider-error");
    if (snapshot() !== candidate) return finish(state, "workspace-changed");
    if (candidate === state.parallelCheckpoint) return finish(state, "passed");

    let failure = { command: "workspace edit", diagnostic: "No new source changes were produced." };
    let context = "";
    if (candidate !== state.start) {
      const build = await checkCommand(gate, state.abort.signal);
      if (active !== state) return;
      if (snapshot() !== candidate) return finish(state, "workspace-changed");
      failure = build;
      if (build.ok) {
        state.checkpoint = candidate;
        state.checkpointGate = build;
        const checked = await checkCommand(behavior, state.abort.signal);
        if (active !== state) return;
        if (snapshot() !== candidate) return finish(state, "workspace-changed");
        if (checked.ok) return finish(state, "passed");
        const feedback = behaviorFeedback(state.start, candidate, checked.diagnostic);
        context = feedback.context;
        failure = { ...checked, diagnostic: feedback.diagnostic };
        if (!state.reachedBehavior) {
          state.reachedBehavior = true;
          state.strategies.clear();
        }
      } else {
        // The checkout may also contain human edits. Never automatically roll back
        // a persistent candidate or replace its tree across an idle boundary.
        const rejected = difference(state.checkpoint, candidate).toString("utf8").slice(0, 2600);
        context = rejected ? "Changes since the last buildable checkpoint:\n" + rejected : "";
      }
    }
    state.lastCandidate = candidate;
    const normalized = failure.diagnostic.replace(/\b[0-9]+(?:\.[0-9]+)?\s*(?:ms|seconds)\b/gi, "<duration>")
      .replace(/\s+/g, " ").trim();
    const fingerprint = JSON.stringify([candidate, failure.command, normalized]);
    state.failures.push(fingerprint);
    if (state.failures.length > 8) state.failures.shift();
    state.noEditStreak = noEdit ? state.noEditStreak + 1 : 0;
    const cycle = repeatedActions(state.failures);
    const loop = state.doomLoop || cycle || repeatedActions(evidence.actions ?? []);
    state.doomLoop = false;
    const lengthOnly = evidence.length && evidence.reasoningOnly;
    const detail = {
      model: state.model?.modelID, checkpoint: state.checkpoint, candidate,
      check: failure.command, noEdit, lengthOnly, loop,
    };
    record(state.sessionID, noEdit ? "no-edit-repair" : "failed", detail);

    const order = lengthOnly || loop ? ["direct", "requirements", "diagnostic"] : recoveryStrategies;
    let strategy = order.find(next => !state.strategies.has(next));
    let switched = false;
    if (!strategy) {
      let tier;
      try {
        tier = await escalationTier(state);
      } catch {
        if (active === state) finish(state, "routing-error");
        return;
      }
      if (active !== state) return;
      if (!tier) {
        if (cycle || state.noEditStreak >= 3) return finish(state, "deadlock");
        strategy = order.find(next => next !== state.strategy);
      } else {
        record(state.sessionID, "escalating", { ...detail, nextModel: tier.id });
        try {
          await unload(state.model.modelID);
        } catch {
          if (active === state) finish(state, "routing-error");
          return;
        }
        if (active !== state || snapshot() !== candidate) {
          if (active === state) finish(state, "workspace-changed");
          return;
        }
        state.model = { providerID: "ollama", modelID: tier.id };
        state.strategies.clear();
        state.failures.length = 0;
        state.noEditStreak = 0;
        strategy = "diagnostic";
        switched = true;
      }
    }

    if (active !== state) return;
    state.strategies.add(strategy);
    state.strategy = strategy;
    state.firstTierTurn = switched;
    state.awaitingRepair = true;
    const intro = strategy === "direct"
      ? "Use a direct read/edit/check sequence. Call a real read or glob tool now, then make a concrete source edit. Avoid planning-only responses."
      : strategy === "requirements"
        ? "Re-read the original requirement and relevant project documentation. Check the public contract at each affected source caller before editing."
        : "Start with the first useful diagnostic and patch the smallest affected source scope. Preserve relevant existing edits.";
    record(state.sessionID, "repair", { ...detail, model: state.model?.modelID, strategy });
    await client.session.promptAsync({
      path: { id: state.sessionID },
      body: { model: state.model, agent: state.agent, parts: [{
        type: "text", synthetic: true,
        text: marker + " " + intro + (switched || strategy !== "diagnostic" || noEdit ? "\nOriginal requirement:\n" + state.request : "") +
          "\nLatest verification signal (" + failure.command + "):\n" + failure.diagnostic +
          (context ? "\n" + context : ""),
      }] },
    }, { throwOnError: true });
  }

  async function verifyCandidate(state) {
    const candidate = snapshot();
    if (candidate === state.parallelCheckpoint) return finish(state, "passed");
    if (candidate === state.checkpoint && state.repairs === 0) return finish(state, "no-edit");

    const build = await checkCommand(gate);
    if (active !== state || snapshot() !== candidate) return finish(state, "workspace-changed");
    let result = build;
    let diagnostic;
    let context = "The patch was retained.";
    if (!build.ok && (state.checkpointGate.ok || build.diagnostic !== state.checkpointGate.diagnostic)) {
      const modes = git(["diff", "--raw", state.checkpoint, candidate]);
      if (/^:(?:160000 [0-9]+|[0-9]+ 160000) /m.test(modes)) return finish(state, "check-error");
      const patch = difference(state.checkpoint, candidate);
      if (patch.length) {
        git(["apply", "--reverse", "--check", "--binary"], { input: patch });
        git(["apply", "--reverse", "--binary"], { input: patch });
        if (snapshot() !== state.checkpoint) throw new Error("Rollback did not restore the checkpoint");
        record(state.sessionID, "rolled-back");
      }
      context = "The candidate introduced a gate failure. The previous checkpoint was restored.";
      if (patch.length) context += "\nRejected diff excerpt:\n" + patch.toString("utf8").slice(0, 2600);
    } else {
      state.checkpoint = candidate;
      state.checkpointGate = build;
      if (!build.ok) return finish(state, "baseline-failed");
      result = await checkCommand(behavior);
      if (active !== state || snapshot() !== candidate) return finish(state, "workspace-changed");
      if (result.ok) return finish(state, candidate === state.start ? "no-edit" : "passed");
      ({ context, diagnostic } = behaviorFeedback(state.start, candidate, result.diagnostic));
    }

    record(state.sessionID, "failed");
    const failure = JSON.stringify([candidate, result.command, result.diagnostic]);
    const repeated = failure === state.previousFailure;
    const handoff = repeated ? await escalationTier(state) : undefined;
    if (!handoff && (state.repairs >= 2 || repeated)) return finish(state, "unresolved");
    try {
      if (handoff) await escalate(state, handoff);
      state.previousFailure = failure;
      state.repairs++;
      state.awaitingRepair = true;
      record(state.sessionID, "repair");
      await client.session.promptAsync({
        path: { id: state.sessionID },
        body: { model: state.model, agent: state.agent, parts: [{
          type: "text",
          text: marker + (handoff ? " Continue the original task.\n" + state.request + "\n" : "") +
            " The approved check `" + result.command + "` failed. " + context +
            "\nRepair the candidate using the following diagnostic data.\n" + (diagnostic ?? result.diagnostic),
        }] },
      }, { throwOnError: true });
    } catch {
      if (active === state) finish(state, "repair-error");
    }
  }

  record(null, "ready");
  return {
    dispose: async () => {
      active?.abort?.abort();
      starting?.abort?.abort();
      starting = undefined;
      active = undefined;
      await pending;
      rmSync(scratch, { recursive: true, force: true });
    },
    "chat.params": async ({ sessionID, model }, output) => {
      if (persistent && active?.sessionID === sessionID && (active.firstTierTurn || active.strategy === "direct") &&
          model.providerID === "ollama" && gemma(active.model) && output.options.think === undefined && output.options.reasoningEffort === undefined) {
        output.options.reasoningEffort = "none";
        if (active.thinkingMessageID !== active.messageID || !active.thinkingRecorded) {
          active.thinkingMessageID = active.messageID;
          active.thinkingRecorded = true;
          record(sessionID, "thinking-off");
        }
      }
    },
    "chat.message": async ({ sessionID, model, agent, messageID }, { parts, message }) => {
      if (parts.some(part => part.type === "text" && part.text.startsWith(handoffResult))) return;
      if (active?.sessionID === sessionID && active.awaitingRepair &&
          parts.some(part => part.type === "text" && part.text.startsWith(marker) && (!persistent || part.synthetic))) {
        active.awaitingRepair = false;
        active.messageID = message?.id ?? messageID;

        active.busy = false;
        return;
      }
      if (persistent && parts.length && parts.every(part => part.type === "text" && part.synthetic)) return;
      await schedule(async () => {
        if (active) {
          // A second request makes exclusive ownership of this checkout uncertain.
          const previous = active;
          if (persistent) finish(previous, "workspace-changed");
          else {
            active = undefined;
            record(previous.sessionID, "workspace-changed");
          }
          if (previous.sessionID !== sessionID) record(sessionID, "workspace-changed");
          return;
        }
        if (persistent && typeof client.session.get === "function") {
          const existing = await client.session.get({ path: { id: sessionID } });
          const goal = existing.data?.metadata?.["kilo.goal"];
          if (goal?.active || goal?.status === "active" || goal?.status === "waiting") return;
        }
        const checkpoint = snapshot();
        const preparation = persistent ? { sessionID, model, checkpoint, abort: new AbortController() } : undefined;
        if (preparation) starting = preparation;
        try {
          const checkpointGate = await checkCommand(gate, preparation?.abort.signal);
          if (preparation?.abort.signal.aborted) return;
          if (snapshot() !== checkpoint) {
            record(sessionID, "workspace-changed");
            return;
          }
          const request = parts.filter(part => part.type === "text").map(part => part.text).join("\n");
          let chosen = model ?? message?.model;
          if (persistent && gemma(chosen) && escalationEnabled(options.escalation)) {
            const available = await installedGemmaTiers(options.ollamaURL, options.ollamaApiKey);
            const first = gemmaTiers.find(entry => available.has(entry.id));
            if (preparation?.abort.signal.aborted) return;
            if (first && message && chosen.modelID !== first.id) {
              chosen = { providerID: "ollama", modelID: first.id };
              message.model = chosen;
              record(sessionID, "selected-smallest-tier");
            }
          }
          if (snapshot() !== checkpoint) {
            record(sessionID, "workspace-changed");
            return;
          }
          active = {
            sessionID, model: chosen, agent, request, start: checkpoint, checkpoint, checkpointGate,
            busy: false, repairs: 0, messageID: message?.id ?? messageID,
            ...(persistent ? { lastCandidate: checkpoint, firstTierTurn: true, strategies: new Set(), failures: [], reachedBehavior: false, noEditStreak: 0,
              abort: preparation.abort } : {}),
          };
          record(sessionID, checkpointGate.ok ? "baseline-passed" : "baseline-failed-check");
          if (persistent && !checkpointGate.ok) finish(active, "baseline-failed");
        } finally {
          if (starting === preparation) starting = undefined;
        }
      });
    },
    tool: {
      ...(options.parallel ? {
        sovereign_parallel_repair: {
          description: "Run the project's configured independent coding branches in isolated worktrees. The result is authoritative after integration checks. Report its exact status.",
          args: {},
          execute: (_, { sessionID, abort }) => schedule(async () => {
            const state = active;
            if (state?.sessionID !== sessionID || state.busy) return "No active verified session.";
            const result = await runParallelRepair({
              directory, scratchHome: stateHome, branches: options.parallel.branches,
              plans: options.parallel.plans, contracts: options.parallel.contracts,
              checks: { gate, behavior }, integrationBranch: options.parallel.integrationBranch, providerID: state.model?.providerID, model: state.model?.modelID,
              modelContexts: options.parallel.modelContexts, escalation: options.escalation, url: options.parallel.ollamaURL ?? options.ollamaURL,
              apiKey: options.parallel.ollamaApiKey ?? options.ollamaApiKey, signal: abort,
              report: event => appendFileSync(journal, JSON.stringify({
                sessionID, ...event, at: new Date().toISOString(),
              }) + "\n", { mode: 0o600 }),
            });
            if (result.status === "passed") state.parallelCheckpoint = snapshot();
            return JSON.stringify(result);
          }),
        },
      } : {}),
      sovereign_verify_candidate: {
        description: "Run the project's approved build and behavior checks on your complete candidate patch. Call after coherent edits and before reporting completion. Fix any returned failure and verify again.",
        args: {},
        execute: async (_, { sessionID }) => schedule(async () => {
          const state = active;
          if (state?.sessionID !== sessionID || state.busy) return "No editable candidate in this session.";
          const candidate = snapshot();
          if (candidate === state.start) return "No candidate changes to verify. Make the requested edits first.";

          const build = await checkCommand(gate);
          const result = build.ok ? await checkCommand(behavior) : build;
          if (active !== state || snapshot() !== candidate) return "The candidate changed during verification. Verify again.";
          record(sessionID, result.ok ? "inline-passed" : "inline-failed");
          if (result.ok) return "The candidate passed the approved build and behavior checks.";
          const feedback = build.ok ? behaviorFeedback(state.start, candidate, result.diagnostic) : {
            context: "Fix the build error before verifying behavior.", diagnostic: result.diagnostic,
          };
          return `Approved check failed (${result.command}).\n${feedback.context}\n${feedback.diagnostic}`;
        }),
      },
    },
    event: async ({ event }) => {
      if (event.type === "session.deleted") {
        const deleted = active ?? starting;
        if (deleted?.sessionID === event.properties.info.id) {
          if (persistent) finish(deleted, "cancelled");
          else active = undefined;
        }
        return;
      }
      const state = active ?? starting;
      if (persistent && state) {
        const properties = event.properties;
        if (event.type === "permission.asked" &&
            properties.sessionID === state.sessionID && properties.permission === "doom_loop") {
          state.doomLoop = true;
          record(state.sessionID, "tool-loop-signalled");
          return;
        }
        if (properties.sessionID === state.sessionID &&
            ((event.type === "session.turn.close" && properties.reason === "interrupted") ||
             (event.type === "session.error" && properties.error?.name === "MessageAbortedError"))) {
          finish(state, "cancelled");
          return;
        }
        if (event.type === "session.turn.close" && properties.sessionID === state.sessionID &&
            properties.reason === "error" && state.awaitingRepair) {
          finish(state, "repair-error");
          return;
        }
        if (event.type === "session.updated" && properties.info?.id === state.sessionID) {
          const goal = properties.info.metadata?.["kilo.goal"];
          if (goal?.active || goal?.status === "active" || goal?.status === "waiting") {
            finish(state, "cancelled");
            return;
          }
        }
      }
      if (event.type !== "session.idle" || !state || active !== state || state.sessionID !== event.properties.sessionID ||
          state.busy || state.awaitingRepair) return;
      state.busy = true;
      setTimeout(() => {
        schedule(() => active === state && (persistent ? verifyPersistent(state) : verifyCandidate(state))).catch(() => {
          if (active === state) finish(state, "check-error");
        });
      }, 0);
    },
  };
}
