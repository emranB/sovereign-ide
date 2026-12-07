# Benchmarks

Best independently verified outcomes across recorded builds. Model tiers and builds varied between runs.

- **React desktop workflow.** Build 0606 completed six prompts using Gemma E4B alone on Windows with Ubuntu Ollama. Chromium verified the title “Sovereign Test App” and the heading “Sovereign says hello” on port 6767. The build passed and tracked shutdown released the port. The dedicated title prompt corrected the initial scaffold title.
- **Shift Board.** A 12m 57s run passed concurrent task updates, restart persistence, validation and the browser workflow. Gemma 12B handled the browser and integrated the result after 31B repaired the API.
- **SQLite migration.** Gemma 12B passed the migration case in 1m 32s, including independent verification.
- **Firmware monitor.** The initial screen passed in 1m 53s with Gemma 12B. A fresh confirmation failed. Repeatability remains open.

The four original starters and graders live under `tests/test_1` through `tests/test_4`. The cases are Shift Board, firmware, SQLite and React respectively. Use `python3 tools/benchmarks/run-ubuntu.py --help` for the runtime, model endpoint and output directory options.
