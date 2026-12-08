# Benchmarks

Two consecutive clean Ubuntu suites passed on image `e91290fb5c3a` with EmbeddingGemma indexing and Gemma E4B escalating only to Nemotron Nano 9B. Think Mode and Full Access were off. The four existing graders were unchanged.

| Benchmark | First pass | Second pass |
| --- | ---: | ---: |
| Shift Board | 139.39 s | 139.11 s |
| Firmware monitor | 109.67 s | 110.23 s |
| SQLite migration | 144.09 s | 144.58 s |
| React six-prompt workflow | 114.74 s | 71.13 s |
| C++ ZeroMQ | 87.88 s | 81.94 s |

The ZeroMQ case builds libzmq v4.3.5 from the pinned checkout in `tests/test_5/libzmq` and links it statically. In both runs, `run.sh` started the publisher and subscriber, waited, collected three exact-topic messages including an empty payload, and verified the transcript. The independent grader passed all eight wire and lifecycle checks. `cleanup.sh` confirmed both processes exited and the loopback port could be rebound.

The fixtures live under `tests/test_1` through `tests/test_5`. See the [ZeroMQ fixture instructions](tests/test_5/README.md) and `python3 tools/benchmarks/run-ubuntu.py --help`.
