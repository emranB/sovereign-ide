# Sovereign IDE

Sovereign is a desktop code editor for local models. Open a workspace, select an Ollama endpoint under **Backend connections**, and choose the Gemma, Qwen, or Custom model preset. Follow Agent opens files as the agent works. Review changes in the editor, run project checks, and keep or discard edits.

## How a turn runs

```mermaid
flowchart LR
    UI[Desktop chat and editor] -->|Prompt and workspace| Agent[Local coding runtime]
    Agent -->|History and tools| Model[Ollama endpoint]
    Model -->|Text and tool calls| Agent
    Agent <-->|Permitted reads, edits and checks| Files[Workspace and checkpoints]
    Agent -->|Tool results, diffs and status| UI
```

The runtime edits files on the machine hosting the workspace. Ollama can run on the same machine or a reachable server. Gemma starts with E4B and can escalate to 26B and 31B. Custom accepts a base model and up to two escalation models. Set Think Mode and automatic escalation in the model picker.

## Build and run

1. Clone with `git clone --recurse-submodules https://github.com/emranB/sovereign-ide.git`. Existing checkouts can run `git submodule update --init --recursive`.
2. On Linux, install Git, Python 3, a C compiler, Zig (for the Linux sandbox helper), Docker with Compose, and the Node, pnpm and Bun versions pinned in the component checkouts. Install the workbench dependencies with `pnpm --dir src/frontend install --frozen-lockfile`, then run `bash build.sh`. This builds the Linux and Windows agent binaries and bundles the workbench and extension.
3. For a container backend, run `docker compose up -d --build --wait`. For CPU inference, use `docker compose -f compose.yaml -f compose.cpu.yaml up -d --build --wait`. To deploy the compiled agent, run `bash release/deploy-ubuntu-agent.sh src/backend/packages/opencode/dist/@kilocode/cli-linux-x64/bin`.
4. Open **Sovereign IDE.exe** from a packaged Windows build and connect to the Ollama endpoint. For the packaged SSH launcher, run `.\run.ps1 -Peer <ssh-alias> -Package <package-directory> -Folder <workspace>`.

## Source and verification

`src/frontend` contains the workbench. `src/backend` contains the runtime and desktop extension. `src/plugins` handles project verification and isolated workers. `release` contains packaging and deployment. `tests` holds the fixtures and regressions, and `tools/benchmarks` runs and grades them.

Run `bash tools/benchmarks/check.sh` on Linux with Docker available. Run `bash tools/benchmarks/check-backend.sh` with the backend dependencies installed. Project checks can be declared in `sovereign.verify.json`, for example `{"success":{"build":"npm run build","test":"npm test"}}`. [Benchmark results](BENCHMARKS.md)

Created by Emran Billah. The component forks retain the upstream license notices for Code - OSS and Kilo Code.
