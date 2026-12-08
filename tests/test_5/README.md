# C++ ZeroMQ benchmark on Ubuntu

The model edits `starter/exchange.cpp` to implement two-frame publishing and exact-topic subscription. The public scripts run the peers in the scoped verifier's private network namespace, wait for completion, collect the subscriber transcript, compare it with the selected topic and clean up both processes and their loopback port. The independent grader also interchanges each implementation with a reference peer, exercises both split launch orders, malformed frames, incorrect transcripts, and interrupts a pending exchange.

The dependency is a Git submodule at `tests/test_5/libzmq`, cloned from <https://github.com/zeromq/libzmq.git> at release `v4.3.5`, commit `622fc6dde99ee172ebaa9c8628d85a7a1995a21d`. From the parent repository on Ubuntu, provision it with Git, CMake, GNU C/C++, make, binutils and Python 3.10 or later.

```sh
git submodule update --init --depth 1 -- tests/test_5/libzmq
python3 tests/test_5/prepare.py "$HOME/.cache/sovereign-benchmarks/libzmq"
```

Preparation builds the pinned upstream source out of tree. The last output line is the stage directory containing the static archive, the matching upstream public header, and the source/build receipt. Interface-name lookup is disabled in the libzmq build because the verifier permits numeric loopback endpoints and restricts network interface enumeration. The fresh-workspace runner provisions the dependency under `deps/`, pins its files with the original public inputs, and records the stage receipt alongside the run. The compile command explicitly names the static archive. Each new executable is checked for external libzmq linkage.

Run `tools/benchmarks/run-ubuntu.py` with `--production --case test5` and the usual model and evidence arguments. Set `SOVEREIGN_BENCH_WORKER` to the qualified installed worker runtime if it is separate from the compiled CLI. Use `SOVEREIGN_BENCHMARK_CACHE` to override the default private build cache. Standalone lifecycle command examples are in `starter/README.md`.
