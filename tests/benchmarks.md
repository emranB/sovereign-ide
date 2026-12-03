# Development benchmarks

Each run starts from a separate copy of a committed starter, with a fresh Windows desktop profile. The Windows app connects to Ubuntu Ollama. The local suites use a 12,288-token serving context and a 2,048-token
per-response allowance. The shipped coding mode starts with thinking off.
External skills are excluded from benchmark profiles. The agent sees the
task README and the public check. The independent grader runs after the agent finishes.

- **test1** builds a browser app and a persistent concurrent API.
- **test2** implements and validates a C11 firmware state machine.
- **test3** implements a transactional SQLite migration and CLI.

```powershell
node tests/run.cjs "<Windows candidate directory>" gemma qwen
```

The Windows run requires Node, Python, Git, Playwright, Edge, and Visual Studio C++ build tools. Start the Ubuntu SSH tunnel with the package launcher’s `-TunnelOnly` option before running. All six runs use the same scenarios, starting files, and scoring rules for both families. The runner saves results and UI screenshots under `tests/.runs-*`.

## Workflow regression checks

The isolated suite covers OpenHands-inspired per-branch verification and
failure feedback, plus Hermes Agent-inspired checkpoint preservation and
model handoff. It also checks cancellation, repeated attempts and existing
user edits. Those controlled checks are separate from the live desktop model
benchmarks.

## Measurement

Report generation uses Ollama's server-side decode timings. The script matches
them to the desktop agent's request order and requires the total decoded
tokens to agree with the API usage counters. Stream buffering can inflate
client-side rate estimates. Per-run wall time includes startup, connecting,
the agent turn, and grading. Prompt-to-completion time and time to first
visible model output are reported separately. Input token totals include cached context.

Capture the timestamps and evaluation lines from the Ubuntu Ollama log for
the run window, then generate the report on Windows.

```powershell
node tests/report.cjs "<results.jsonl>" "<ollama timing log>"
```

## Results

The December 2026 Windows desktop candidate ran against Ollama 0.40.16 on Ubuntu with an Intel Core i7-13620H, 31 GiB of measured system RAM, and an RTX 4060 Laptop GPU with 8 GiB of VRAM. Ollama served one inference request at a time.

**Gemma passed 1 of 3. Qwen passed 0 of 3.** The two suites had different installed coding model sizes, so this measures the shipped configurations on this machine. Each result is one fresh attempt. The harness recognizes terminal agent errors and allows eight minutes without activity before ending a silent session. There is no overall coding-turn deadline.

### Gemma / test1

**Independent check failed**. 137.5 s from prompt to end, 153.6 s overall. The API imported a nonexistent export from `node:crypto`. Browser files were untouched.

- `gemma4:26b-a4b-it-qat`. 11 requests, 92,391 input tokens, 2,192 output tokens, 33.55 output tokens/s, and 9.17 s mean first output.
- `gemma4:12b-it-qat` (session title). 1 requests, 1,105 input tokens, 8 output tokens, 22.27 output tokens/s, and 11.61 s mean first output.

### Gemma / test2

**Pass**. 157.6 s from prompt to end, 174.4 s overall. Passed independent checks for wraparound timing, hysteresis, debounce, alarm reset, and extreme limits.

- `gemma4:26b-a4b-it-qat`. 10 requests, 82,994 input tokens, 2,536 output tokens, 33.63 output tokens/s, and 12.13 s mean first output.
- `gemma4:12b-it-qat` (session title). 1 requests, 879 input tokens, 6 output tokens, 22.53 output tokens/s, and 9.77 s mean first output.

### Gemma / test3

**Independent check failed**. 159.4 s from prompt to end, 174.8 s overall. Passed the public smoke check. The migration exited the process on a duplicate SKU when invoked as a library.

- `gemma4:26b-a4b-it-qat`. 11 requests, 83,743 input tokens, 1,953 output tokens, 34.01 output tokens/s, and 10.33 s mean first output.
- `gemma4:12b-it-qat` (session title). 1 requests, 664 input tokens, 5 output tokens, 24.24 output tokens/s, and 10.60 s mean first output.

### Qwen / test1

**Independent check failed**. 254.6 s from prompt to end, 270.6 s overall. A same-model worker ran. The API failed to load because `server` was undefined. Follow Agent did not open the worker's file in the parent view.

- `qwen3.5:4b`. 34 requests, 279,405 input tokens, 12,379 output tokens, 60.74 output tokens/s, and 3.34 s mean first output.

### Qwen / test2

**Context limit and independent check failed**. 112.6 s from prompt to end, 128.9 s overall. Context compaction exhausted three attempts. The candidate compiled and entered ALARM on the first high sample. The requirement was to enter ALARM on the second sample.

- `qwen3.5:4b`. 18 requests, 142,658 input tokens, 5,165 output tokens, 62.19 output tokens/s, and 2.66 s mean first output.

### Qwen / test3

**Context limit and independent check failed**. 111.4 s from prompt to end, 127.8 s overall. Context compaction exhausted three attempts. The migrated IDs, normalized SKUs, and quantities did not match the independent check.

- `qwen3.5:4b`. 30 requests, 258,294 input tokens, 4,897 output tokens, 61.76 output tokens/s, and 1.70 s mean first output.

The desktop followed the edited file for all three Gemma tasks and the Qwen firmware and migration tasks. The six live runs did not exercise a cross-tier handoff. A Windows integration check exercised higher-tier handoff, same-model delegation, Custom handoff, and connection recovery with a controlled provider.

The terminal-error observer was corrected before the measured Qwen firmware and migration runs. Those two cases restarted from fresh starters with the same editor, prompts, models, and graders used in the other measured runs. Earlier development attempts are excluded.

The follow-up workbench build restores the Agent tab after restart when its dock is visible. The measured agent, models, fixtures, and grading are the same.
