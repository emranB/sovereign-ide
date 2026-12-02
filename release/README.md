# Build and setup

This repository pins the editor and agent source trees. Use Git, the Node and pnpm versions pinned by the editor, and the Bun version pinned by the agent. The compiled Linux agent also requires Zig. Download the build dependencies, Electron, and Ollama models while connected.

~~~sh
git clone --recurse-submodules https://github.com/emranB/sovereign-ide.git
cd sovereign-ide
(cd kilo && bun install --frozen-lockfile && bun packages/kilo-vscode/script/local-bin.ts --compiled)
(cd kilo/packages/kilo-vscode && bun run bundle)
node release/local-config.mjs > kilo/packages/kilo-vscode/sovereign.local.jsonc
(cd vscode && pnpm install --frozen-lockfile)
~~~

Start the editor from the editor checkout with `scripts/code.sh` on Linux or `scripts/code.bat` on Windows. Pass `--extensionDevelopmentPath` with the absolute path to `kilo/packages/kilo-vscode`. The first development launch prepares Electron and the built-in extensions. Set `VSCODE_SKIP_PRELAUNCH=1` on subsequent offline launches.

## Ollama and providers

Start Ollama locally with cloud features disabled (`OLLAMA_NO_CLOUD=1`) for offline use. The optional Windows tunnel launcher takes `-Peer` with an SSH host alias and keeps the workspace on Windows. Place it beside your packaged editor and `sovereign.local.jsonc` before running it.
The model picker displays whether the configured Ollama endpoint has each
model. Use the download icon beside a missing model or **Add Ollama model**
to enter a tag. Weights are downloaded to the machine running Ollama.
**Refresh models** checks the endpoint again after it starts or reconnects.

Open the model picker above the conversation to choose **Gemma**, **Qwen**,
or **Custom**. The two families list only matching Ollama chat models. Gemma
defaults to 26B when installed. In Custom, check the models to make available
and select the strongest one for handoff, then choose **Apply models**.
Configure additional endpoints under **Manage providers**. Custom models
from remote providers can receive the prompt and task context when selected
or delegated. Embeddings use the project’s separate Indexing configuration.

With **Auto escalation** enabled, the agent can request a stronger model for
a difficult subtask. The runtime selects the strongest eligible model in the
active suite. An Ollama model must appear in the server inventory to receive
the handoff. Regular parallel tasks keep the parent model. With auto escalation
off, delegated work also keeps the parent model. This setting applies to the
desktop agent; the isolated benchmark verifier below has its own controls.

Generate the Windows config with `node release/local-config.mjs`. The default
Gemma class uses Gemma 4 26B for coding, Gemma 4 12B for small requests and
memory, and EmbeddingGemma 2 270M for indexing. Pass `qwen` to use Qwen 3.5 4B
and Qwen3-Embedding 0.6B, or `custom path/to/models.json` to select the models
for each role. The custom JSON takes `model`, `small_model`, `memory_model`, and
an `indexing` object with `model` and `dimension`. Download the chosen models
in Ollama. Enable indexing in the project's Indexing settings to grant access
to its files. The generated config points to loopback Ollama. To deploy the authenticated
Ubuntu workspace backend, run
`bash release/deploy-ubuntu-agent.sh /path/to/compiled/cli/bin`
after the Ubuntu Ollama stack starts. The agent API binds to Ubuntu loopback
on port 14096. Projects opt in to verified parallel work through their
verifier configuration.

## Workspace layout

Use **Layout** in the title bar to restore hidden panes, choose a dock position, or switch to editor-only. Drag the Files or Chat handle to a highlighted dock target, or focus the handle and press Enter. Follow Agent opens completed edits, and Pin File keeps the current editor in place. Expand Review opens the change review. Use **Layout → Return from Review** to restore the previous arrangement.

## Repeatable UI release checks

On Ubuntu, use the pinned toolchains and installed dependencies for both forks. From this repository run:

```sh
bash release/check-ui.sh /path/to/workbench /path/to/agent /path/to/new-bundle
```

To build the Linux and Windows CLI binaries together, install the locked
platform dependencies and build both x64 targets from the agent checkout:

```sh
bun install --frozen-lockfile --os='*' --cpu='*'
(cd packages/opencode && bun run script/build.ts --target=linux-x64 --target=win32-x64 --skip-install)
```

The UI check command checks whitespace and types, runs the targeted agent tests, and builds both bundles. Assemble the Windows candidate with these bundles and the Sovereign theme. Run the checks below against that candidate in a Windows desktop session. Each run opens an isolated profile and scratch workspace. Run the checks in order because they use real keyboard and pointer input.

```powershell
node release/checks/layout.cjs "<Windows candidate directory>"
node release/checks/restart.cjs "<Windows candidate directory>"
node release/checks/model-panel.cjs "<Windows candidate directory>"
# Run after starting the Ubuntu tunnel with -TunnelOnly.
node release/checks/ubuntu-models.cjs "<Windows candidate directory>"
```

Playwright must be resolvable by Node. Set `SOVEREIGN_PLAYWRIGHT_PATH` to the absolute path of an existing Playwright package if needed. The layout check covers both panel types, cancellations, keyboard docking, a 48-file workspace, and a narrow window. The restart check verifies that an empty workspace and its restored layout survive restart. The model panel check covers suite filtering, custom enrollment, strongest-model handoff with escalation on, same-model delegation with escalation off, downloads, and chat through a controlled OpenAI-compatible endpoint. Review the saved screenshots before promoting a release.

Place the Ubuntu launcher, generated `sovereign.local.jsonc`, and a
`README.txt` with launch instructions in a metadata directory. Package
the tested Windows candidate and validate the archive with:

```powershell
python release/package-windows.py "<Windows candidate directory>" "<metadata directory>" "<release.zip>"
```

## Model routing and verification

The Windows launcher connects the local editor and agent to Ubuntu Ollama
over loopback. The workspace stays on Windows. Ollama loads models on demand
and queues requests when configured with a single inference slot.

For automatic repair, enable the verifier in an exclusive disposable Docker
Git checkout with `SOVEREIGN_VERIFY=1` and an isolated `XDG_STATE_HOME`.
Configure approved project build and behavior commands. Use a trusted project
with a starting Git commit. For this integration checkout, the sample project
is under `test/`.

```json
{
  "plugin": [
    ["./plugins/verify.mjs", {
      "escalation": true,
      "checks": {
        "gate": ["npm", "--prefix", "test", "run", "build"],
        "behavior": ["npm", "--prefix", "test", "test"]
      }
    }]
  ]
}
```

The verifier retains a buildable patch for behavior repair and rolls back a
new build failure to the last buildable checkpoint. A repeated failure can hand the
current patch and diagnostics from Gemma 12B to a 26B child, then to a 31B
child. The original session receives the outcome after the same checks run
on the final candidate. This verifier assumes exclusive edit access to its checkout.
Use separate worktrees for concurrent writers.

### Persistent verified coding

For an isolated coding run, add `"persistent": true` to the verifier
options above. Use an ordinary coding turn on the installed Kilo backend.
The verifier uses the session queue, tool outcomes, approved project
checks, Stop, and installed Ollama model detection. It retains the goal
across repair turns. With automatic switching enabled, it starts an
eligible Gemma task on the first installed tier and advances only through
installed tiers. The first eligible Gemma turn at each tier starts with thinking off.
Turning off auto-switch keeps the selected model.

Each repair carries the failing check and a focused next step. The policy
can refresh the requirement, request a direct edit, or hand the same task
to a higher tier. At the highest tier, repeated failing state after
distinct repair strategies is a deadlock. Novel attempts can continue.
A user interruption cancels the verified run. Commands and tools still
follow Kilo's permissions.

Use a scratch worktree. Persistent repair uses the last buildable
checkpoint to explain a build regression and keeps the working copy
intact when edit ownership is uncertain. The local verification journal
records the attempt history for diagnosis. The persistent verifier is
opt-in and its active controller is scoped to the running backend process.

On Ubuntu, `benchmark/verified-goal.test.mjs` exercises the controller in
the Node 22 workspace container. With the compiled Kilo CLI on PATH,
`benchmark/verified-goal-runtime.test.mjs` uses a local scripted provider to
check the first request and the deadlock transition at every tier.
Run `benchmark/run.mjs` with
`BENCH_VERIFIED_GOAL=1` in an isolated workspace container to run the cache
fixture through the native Kilo backend. Pass a Gemma model ID and set
`OLLAMA_BENCH_URL` to its Ollama endpoint. The verifier sees the public
tests. The benchmark runs the independent scorer after the verifier has
stopped. Set `BENCH_VERIFIED_TASK=async` for the async job runner.

### Parallel worktree repair

To opt in to parallel changes, add `parallel.branches` and `parallel.plans`
to the verifier options and ask the agent to run `sovereign_parallel_repair`.
Each branch specifies a `name`, `request`, writable relative `files`, and
read-only relative `context` files. Map each name to its approved check
command array in `parallel.plans`. Optionally map a branch name to an approved
interface check in `parallel.contracts`. It runs before that branch's behavior
check. The optional `ollamaURL` sets the Ollama endpoint for verification.
`parallel.ollamaURL` can override it for workers. For an authenticated
endpoint, supply `ollamaApiKey` or `parallel.ollamaApiKey` through local
configuration. Set `parallel.integrationBranch` to the branch that
can repair a failed combined check using its own writable files and the
merged versions of its context files. Use two or three branches with disjoint
file scopes. Start with a Git commit and provision any dependencies needed by
the isolated worktrees. The workflow uses tracked workspace contents as its
baseline. Existing staged and working-tree edits are preserved.

Each branch has its own Git worktree. Ollama streams each proposal, and the
worker applies the complete proposal after validation. Failed checks return the
check name and diagnostic. An unchanged candidate reuses its previous failure.
With automatic switching enabled, a branch can escalate without
restarting the other branches. The changes are assembled and verified in a
separate worktree before the combined patch is applied. A branch failure,
integration failure, or concurrent workspace edit prevents publication.

Run the three coding challenges with `node --test benchmark/parallel.test.mjs`.
Set `SOVEREIGN_PARALLEL_LIVE=1` in the workspace container to use Ollama.
Set `SOVEREIGN_FORCE_LADDER=1` to inject repeatable lower-tier failures in the
hard case and check the full escalation path.

Verification events are appended to
`$XDG_STATE_HOME/sovereign-verification.jsonl`. Use the approved checks for
repair feedback and keep independent benchmark assertions outside the
model's checkout.
