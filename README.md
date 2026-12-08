# Sovereign IDE

A desktop code editor for local models. Open a workspace, choose an Ollama endpoint under **Backend connections**, then select a model family. Follow Agent opens the files being edited. Review inline changes in the editor or compare files in Changes.

```mermaid
flowchart LR
    IDE[Desktop editor] -->|Prompt and workspace| Agent[Backend agent]
    Agent -->|Model request| Ollama[Ollama]
    Ollama -->|Text and tool calls| Agent
    Agent <-->|Reads, edits and checks| Workspace[Workspace]
    Agent -->|Progress and diffs| IDE
```

## Build and run

Clone with `git clone --recurse-submodules https://github.com/emranB/sovereign-ide.git`. Use the Node and pnpm versions pinned by the frontend, the Bun build pinned in `src/backend/script/kilocode/bun.json`, and the platform build tools for Code - OSS. Linux native builds also need Zig 0.14.0. Container builds require Docker with BuildKit and Compose. On Ubuntu the Docker agent runs shell and search through a private, same-UID systemd user socket on the host. The host needs Python 3, libseccomp2 and unprivileged user namespaces. Native shell and search also require these dependencies and ripgrep. [Ubuntu confinement and qualification](src/backend/docs/sovereign-filesystem.md#ubuntu-process-confinement)

| Setup | Ubuntu 22.04 | Windows x64 |
| --- | --- | --- |
| Native editor and backend | `./build_and_run.sh` | `.\build_and_run.bat` |
| Native editor and Docker backend | `./build_and_run.sh --docker=true` | `.\build_and_run.bat --docker=true` |

Both launchers detect the host OS. `--docker=false` is the default. The root `build_and_run_docker.sh` and `.bat` are shortcuts for `--docker=true`. Add `--ollama=true` to install or start Ollama alongside the backend. The default uses an existing Ollama service. Download model weights from the IDE's model picker. The agent listens on `127.0.0.1:4096` and Ollama defaults to `127.0.0.1:11434`. Docker mounts this checkout at `/workspace`. Set `SOVEREIGN_GPU=0` for CPU-only Docker inference or `SOVEREIGN_OLLAMA_URL` to use an existing endpoint reachable from the backend.

For separate machines or an existing build, use the component scripts directly:

| Component | Scripts |
| --- | --- |
| `src/frontend/scripts` | `build` and `run` build and open the native editor. |
| `src/backend/scripts` | `build` and `run` manage the native agent. `build.docker` and `run.docker` build and start the container. All four accept `--ollama=true\|false`. |

Use the `.sh` files under `Linux/ubuntu22.04` or the `.ps1` files under `Windows`. A standalone editor runs tools beside its workspace and can use a remote Ollama connection. To stop the container services, run `docker compose -f src/backend/scripts/compose.yaml --profile ollama down`. Model data stays in its Docker volume.

## Models

| Selection | Models |
| --- | --- |
| Gemma | E4B, then 26B A4B and 31B QAT. EmbeddingGemma handles indexing and CodeGemma 2B handles completion. |
| Qwen | Qwen 3.5 4B with Qwen3 Embedding 0.6B. |
| Custom | Choose a base and up to two escalation models. Gemma 12B QAT, North Mini Code 1.0 Q4_K_M and installed Ollama models can be used here. |

For the benchmark configuration, select **Custom**, choose Gemma E4B as the base and Nemotron Nano 9B v2 Q4_K_M as the only escalation. Enable EmbeddingGemma indexing and leave Think Mode and Full Access off. For an imported Nano GGUF on Ollama 0.40.21, use the [template installer](tools/models/nemotron-nano-v2/install.py).

Run `bash tools/benchmarks/check.sh` for release checks and `bash tools/benchmarks/check-backend.sh` for backend regressions. [Benchmark results](BENCHMARKS.md)

Created by Emran Billah. The component forks retain the upstream license notices for Code - OSS and Kilo Code.
