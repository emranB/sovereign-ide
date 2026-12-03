# Build and run Sovereign IDE

Clone with `git clone --recurse-submodules`. Install the Node, pnpm, and Bun versions pinned in the forks. Install frontend dependencies in `src/frontend` with `pnpm install --frozen-lockfile`. Run `bash build.sh` from the root to build the two agent binaries, check the frontend, and bundle the desktop workbench and extension.

The Windows portable archive includes a branded workbench, the agent binary, and the connection launcher. The desktop extension is built from `src/backend/packages/kilo-vscode`. The shell scripts in the root and `release` use the pinned sources. `release/package-windows.py` archives a tested Windows candidate, with launcher, generated config, and setup notes in its metadata directory.

## Connect to Ollama

For local use, start Ollama and install the desired models. Open Sovereign IDE and choose **Backend connections**, then **Local Ollama**. For Ubuntu, start `docker compose -f compose.yaml up -d --build --wait`. Append `-f compose.cpu.yaml` on machines without a compatible GPU.

Start the Windows package with the supplied Ubuntu launcher and your SSH alias. The launcher opens the local desktop. Clicking **Ubuntu Ollama** opens the SSH tunnel and checks the Ollama inventory. The model picker appears after the check succeeds.

```powershell
.\run.ps1 -Peer <SSH-host> -Package "<unzipped package>" -Folder "<Windows workspace>"
```

Download model weights through the picker or in the server's Ollama console. Gemma and Qwen show only matching chat models. Custom lets you enroll connected provider models and choose the strongest one for a difficult handoff. Selecting a remote provider permits that provider to receive task context. Keep cloud providers disabled for offline use.

## Verification

Run `bash tests/check.sh` on Ubuntu. The CI workflow runs static checks and the workflow regressions without network access in the execution container. The release desktop checks are under `release/checks`. See [benchmarks](../tests/benchmarks.md) for full-pipeline reproduction.

Projects can declare approved commands in a root `sovereign.verify.json`. For example:

```json
{"success":{"build":"npm run build","test":"npm test"}}
```

The optional verified coding plugin in `src/plugins` is for trusted projects in isolated Docker Git worktrees with `SOVEREIGN_VERIFY=1` and an isolated `XDG_STATE_HOME`. It keeps a checkpoint, returns configured failures for repair, and applies the opt-in model escalation policy. The regular Windows workbench launches its local agent and uses the selected backend for inference.
