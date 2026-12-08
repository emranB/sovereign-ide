# Benchmarks

Best independently verified outcomes across recorded builds. Model tiers and builds varied between runs.

- **React six-prompt workflow.** Two fresh runs on Ubuntu build `16bf475c68b2` passed in 53.54 s and 51.21 s. Gemma E4B completed both with EmbeddingGemma and no escalation. Each run built the app and served it on port 6767. Chromium verified the title "Sovereign Test App" and heading "Sovereign says hello". Tracked shutdown exited the process and released the port. An earlier Windows desktop run with Ubuntu Ollama also passed all six prompts.
- **Shift Board.** Two fresh, unattended runs on Ubuntu build `16bf475c68b2` passed the original grader in 116.33 s and 130.06 s. EmbeddingGemma indexed the workspace. Gemma E4B and Nemotron Nano 9B handled the coding with Think Mode and Full Access off. Both runs passed concurrency, restart persistence, input validation and Chromium interaction. The graded files matched the verified files byte for byte. In the second run, the initial log snapshot missed the final verification entry, which was confirmed in the backend log for the same session and checkpoint.
- **SQLite migration.** Gemma 12B passed the migration case in 1m 32s, including independent verification.
- **Firmware monitor.** The initial screen passed in 1m 53s with Gemma 12B. A fresh confirmation failed. Repeatability remains open.

The four original starters and graders live under `tests/test_1` through `tests/test_4`. The cases are Shift Board, firmware, SQLite and React respectively. Use `python3 tools/benchmarks/run-ubuntu.py --help` for the runtime, model endpoint and output directory options.
