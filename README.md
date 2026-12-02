# Sovereign IDE

An offline-first code editor with a local coding agent, built around your workspace and your models.

- **Run completely offline.** Once the editor, Ollama, and model weights are installed, editing and local inference work without internet access or a cloud account.
- **Zero built-in telemetry.** The editor and agent have telemetry collection, crash reporting, and trace exports disabled.
- **Model suites.** Choose Gemma or Qwen for local coding, or check the models you want in Custom. Enable **Auto escalation** to let a difficult subtask use the strongest approved model available.
- **Tuned for Gemma.** Project checks return failures for repair, and independent work can run in isolated Git worktrees before changes are combined.
- **Stay in control of edits.** Follow the agent across files, inspect colored inline diffs, and accept or reject changes at line, file, or workspace level. Dock or hide the agent, editor, and file explorer to suit your workflow.

![Sovereign Agent beside the editor with the file explorer docked below](docs/workspace.png)

![The Sovereign model picker showing local Gemma models](docs/models.png)

## Get started

Install Ollama and download a model before going offline. Windows can also run the editor and workspace locally while connecting to Ollama on Ubuntu over SSH. The default is Gemma 4 26B A4B QAT. Gemma 4 12B QAT is a smaller option.

```sh
ollama pull gemma4:26b-a4b-it-qat
```

Open Sovereign IDE, select an installed model in the model picker, and open a workspace. See the [source build and setup guide](release/README.md) for toolchains, local configuration, and verification.

Created by **Emran Billah**. Built on [Code – OSS](https://github.com/microsoft/vscode/blob/main/LICENSE.txt) and [Kilo Code](https://github.com/Kilo-Org/kilocode/blob/main/LICENSE), distributed under their respective MIT notices in the pinned forks.
