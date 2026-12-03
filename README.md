# Sovereign IDE

An offline-first desktop editor with a coding agent that runs with your models. Built-in telemetry, crash reporting, and trace exports are disabled.

- **Local model suites.** Use Gemma or Qwen, or choose approved models in Custom. Connect to Ollama on the same machine or on Ubuntu over SSH.
- **Local coding workflow.** Follow the agent between files, inspect colored diffs, review changes by line, file, or workspace, and run project verification.
- **Flexible workspace.** Dock, resize, or hide the agent, editor, and files. Restore them from the Layout menu.

![Sovereign Agent verifying a SQLite migration while Follow Agent keeps the edited file in view](docs/follow-agent.png)

![Backend chooser showing the configured Ubuntu Ollama connection](docs/backend-connection.png)

## Run

Open Sovereign IDE. Select **Backend connections** and choose your Ollama backend. When the connection is ready, choose your model suite and an installed model.

The [build and setup guide](release/README.md) describes the root build, launch, and Compose files. See [benchmarks](tests/benchmarks.md) for fresh-workspace runs of the three development tasks.

## Agent workflow

Sovereign uses OpenHands-inspired isolated work and feedback-driven repair,
plus Hermes Agent-inspired checkpoints and model handoff. The opt-in
verifier runs project checks, feeds actionable failures back into the session,
and preserves existing edits. A repeated failure can move work to an
approved installed model. These behaviors run in Sovereign's agent and are
covered by the isolated workflow regression suite.
[OpenHands](https://docs.openhands.dev/openhands/usage/run-openhands/github-action) ·
[Hermes checkpoints](https://hermes-agent.nousresearch.com/docs/user-guide/checkpoints-and-rollback) ·
[Hermes fallback](https://hermes-agent.nousresearch.com/docs/user-guide/features/fallback-providers)

## Source

`src/frontend` pins the desktop workbench. `src/backend` pins the agent and its desktop extension. `src/plugins` contains the optional verified coding workflow. Development fixtures and release regression checks are under `tests`.

Created by **Emran Billah**. Built on [Code – OSS](https://github.com/microsoft/vscode/blob/main/LICENSE.txt) and [Kilo Code](https://github.com/Kilo-Org/kilocode/blob/main/LICENSE) under the MIT notices in the pinned forks.
