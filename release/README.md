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

The default model is `gemma4:26b-a4b-it-qat`. For verified work, automatic
switching only chooses stronger Gemma models listed by the configured
Ollama endpoint. It skips missing tiers and stays local. Choose
**Manage providers** in the picker to add an OpenAI-compatible, OpenAI,
or Anthropic endpoint with the existing provider settings. Selecting a
remote model sends the request and its context to that provider.

Generate the Windows config with `node release/local-config.mjs`. It defaults
to loopback Ollama and leaves indexing disabled. To deploy the authenticated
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

The command checks whitespace and types, runs the targeted agent tests, and builds both bundles. Assemble the Windows candidate with these bundles and the Sovereign theme. Run both checks below against that candidate in a Windows desktop session. Each run opens an isolated profile and scratch workspace. Run the checks in order because they use real keyboard and pointer input.

```powershell
node release/checks/layout.cjs "<Windows candidate directory>"
node release/checks/restart.cjs "<Windows candidate directory>"
node release/checks/model-panel.cjs "<Windows candidate directory>"
```

Playwright must be resolvable by Node. Set `SOVEREIGN_PLAYWRIGHT_PATH` to the absolute path of an existing Playwright package if needed. The layout check covers both panel types, cancellations, keyboard docking, a 48-file workspace, and a narrow window. The restart check verifies that an empty workspace and its restored layout survive restart. The model panel check covers missing and installed states, progress, cancellation, a new tag, and chat through a controlled OpenAI-compatible endpoint. Review the saved screenshots before promoting a release.

## Model routing and verification

New sessions default to Gemma 26B. Gemma 12B, 31B, North Mini Code, Qwen, and
GPT-OSS remain available. The **Sovereign Auto Switch** checkbox in VS Code
Settings defaults to enabled. With it off, delegated Ollama tasks inherit the
current model. Kilo can still run independent work in background sessions.
Local inference requests queue when the backend has a single inference slot.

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
