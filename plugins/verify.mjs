import { approvedCommand, escalationEnabled, gemmaTiers, installedGemmaTiers, ollamaAuthorization, ollamaEndpoint, runParallelRepair } from "./parallel.mjs";
import { execFile, execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";

const marker = "[Sovereign verification]";
const handoffResult = "[Sovereign handoff result]";
const defaultChecks = { gate: ["npm", "run", "build"], behavior: ["npm", "test"] };

export async function SovereignVerify({ client, directory }, options = {}) {
  const stateHome = process.env.XDG_STATE_HOME;
  if (process.env.SOVEREIGN_VERIFY !== "1" || !stateHome || !existsSync("/.dockerenv")) return {};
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
  const record = (sessionID, status) => {
    appendFileSync(journal, JSON.stringify({ sessionID, status, at: new Date().toISOString() }) + "\n", { mode: 0o600 });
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
    const first = diagnostic.split("\n").find(line => /^(FAIL\s|not ok\b)/i.test(line.trim()));
    const focus = first?.trim() || diagnostic;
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

  function checkCommand([executable, ...args]) {
    return new Promise(resolve => {
      execFile(executable, args, { cwd: directory, timeout: 30_000, maxBuffer: 128 * 1024 },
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
  let pending = Promise.resolve();
  const schedule = action => {
    const run = pending.then(action);
    pending = run.catch(() => {});
    return run;
  };
  const finish = (state, status) => {
    if (active === state) active = undefined;
    record(state.sessionID, status);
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
      active = undefined;
      await pending;
      rmSync(scratch, { recursive: true, force: true });
    },
    "chat.message": async ({ sessionID, model, agent }, { parts }) => {
      if (parts.some(part => part.type === "text" && part.text.startsWith(handoffResult))) return;
      if (active?.sessionID === sessionID && active.awaitingRepair &&
          parts.some(part => part.type === "text" && part.text.startsWith(marker))) {
        active.awaitingRepair = false;
        active.busy = false;
        return;
      }
      await schedule(async () => {
        if (active) {
          // A second request makes exclusive ownership of this checkout uncertain.
          const previous = active;
          active = undefined;
          record(previous.sessionID, "workspace-changed");
          if (previous.sessionID !== sessionID) record(sessionID, "workspace-changed");
          return;
        }
        const checkpoint = snapshot();
        const checkpointGate = await checkCommand(gate);
        if (snapshot() !== checkpoint) {
          record(sessionID, "workspace-changed");
          return;
        }
        const request = parts.filter(part => part.type === "text").map(part => part.text).join("\n");
        active = { sessionID, model, agent, request, start: checkpoint, checkpoint, checkpointGate, busy: false, repairs: 0 };
        record(sessionID, checkpointGate.ok ? "baseline-passed" : "baseline-failed-check");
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
              escalation: options.escalation, url: options.parallel.ollamaURL ?? options.ollamaURL,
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
        if (active?.sessionID === event.properties.info.id) active = undefined;
        return;
      }
      const state = active;
      if (event.type !== "session.idle" || !state || state.sessionID !== event.properties.sessionID || state.busy) return;
      state.busy = true;
      setTimeout(() => {
        schedule(() => active === state && verifyCandidate(state)).catch(() => {
          if (active === state) finish(state, "check-error");
        });
      }, 0);
    },
  };
}
