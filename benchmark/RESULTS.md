# Sovereign IDE v0.0.0 benchmark baseline

## Current deployment results

Measured on Ubuntu with 31 GiB system memory, an RTX 4060 Laptop GPU with
8 GiB VRAM, Ollama 0.40.16, a 12K context for the routing run, Flash
Attention, and a Q8 attention cache. Each task started from the same
fixture. A pass required a build and the independent behavior checks.

| Configuration | Task | Result | Time |
| --- | --- | --- | --- |
| Gemma 31B QAT | Cache invalidation | Pass | 19m 50s |
| Gemma 26B A4B QAT | Cache invalidation | Unresolved after six repairs | 33m 25s |
| 26B with 31B handoff | Cache invalidation | Pass and parent notified | 36m 13s |
| 26B with escalation available | Async job runner | Pass after one repair on 26B | 10m 11s |

The cache handoff occurred at 9m 42s. The async job used about 5.29 GiB
of reported VRAM. On the cache task, observed generation was about
35 tokens/sec for 26B with all 31 layers on the GPU and about 3 tokens/sec
for 31B with 15 of 61 layers offloaded. Generation speed is sampled during
inference. Task time includes tool calls, scoring, and any repair turns.
These single-run results establish a verified handoff, with no demonstrated
latency gain on the cache task and no estimate of repeatability.

An additional Ubuntu run on an isolated Docker network passed both tasks.
Cache invalidation passed in 59m 43s with one repair and a 31B handoff.
The parent session received the child result. The async job passed in 3m 22s
on 26B without escalation. Both results passed the independent behavior checks.

### Reproduce the routing run

From the checkout on Ubuntu, with both Gemma models installed and the
backend running:

```sh
docker run --rm --init --read-only --user node --cap-drop ALL \
  --security-opt no-new-privileges --network sovereign-ide_default \
  --label com.docker.compose.project=sovereign-benchmark \
  --pids-limit 256 --memory 3g --tmpfs /tmp:rw,exec,nosuid,size=768m,mode=1777 \
  -e HOME=/tmp/home -e KILO_TELEMETRY_LEVEL=off -e BENCH_HANDOFF=1 \
  --mount "type=bind,src=$PWD/benchmark,dst=/bench/benchmark,readonly" \
  --mount "type=bind,src=$PWD/kilo.jsonc,dst=/bench/kilo.jsonc,readonly" \
  sovereign-ide-workspace node /bench/benchmark/run.mjs
```

Run on a quiet backend because the benchmark unloads models during handoff.
It runs cache invalidation first, then async jobs. The agent turn has no
wall-clock cutoff. The runner advances on a verified candidate or a repeated
unverified state after repair. Omit `BENCH_HANDOFF` to run the stock
145-second benchmark across the configured models. Pass model IDs to
select a subset.

## Historical baseline

The [v0.0.0 development tag](https://github.com/emranB/sovereign-ide/tree/v0.0.0)
pins the editor and extension sources. The benchmark fixtures were added
on main in `cb4e4cc`, and retry support in `8f053fb`.

## Stock Kilo

Ubuntu, Kilo 7.8.40, Ollama 0.40.16, one model loaded at a time. Each of
the five models received the same five fixtures, a fresh checkout and
Kilo state, and 145 seconds per task. Project memory and indexing were
disabled. Independent checks scored the resulting patch.

1. One-line shipping boundary fix
2. Two-file status feature
3. Cross-file configuration contract
4. Async job runner
5. Concurrent cache invalidation

- **Gemma 4 E4B — 0/5.** First failure at level 1.
- **Qwen 3.5 4B — 2/5.** Passed levels 1 and 2 in 13.6 and 14.9 seconds.
- **GPT-OSS 20B — 2/5.** Passed level 1 and level 4, the latter in 84.6 seconds.
- **Nemotron Bolt E4B — 2/5.** Passed levels 1 and 2 in 26.7 and 30.2 seconds.
- **North Mini Code 1.0 Q4_K_M — 2/5.** Passed levels 1 and 2 in 76.9 and 56.3 seconds. Timed out on levels 3–5.

The first pass yielded **8/25**. No model passed levels 3 or 5.
One fresh retry per failed pair recovered **0/17**, leaving scores unchanged.

## Gemma diagnostic runs

The guided run shared five minutes across all five levels. It used exact
source paths, failure diagnostics, and up to three turns per task with
the current patch preserved. Gemma passed level 1 on the first guided
turn in 19.8 seconds and finished **1/5 in 11 turns**.

The instrumented repeat finished **0/5 in 14 turns**. Levels 1, 2, and 4
produced text resembling tool calls with zero executed calls. On levels 3
and 5 the edits built but failed behavior checks. The public npm test only
imported the entry point. These diagnostic runs used a different budget
and exposed failure details to the model, so their scores are exploratory.

## First target after v0.0.0

Run stock Gemma, stock Qwen, and modified Gemma on the same fixtures within
145 seconds per task. Modified Gemma must pass at least **3/5** and beat
stock Qwen on the matched rerun. Then repeat on held-out repositories.
Score with independent tests and report timeouts, tool errors, and time
to a verified patch.

## Kilo prompt and tool tuning

Same five fixtures and 145-second cap. The tuned prompt lists the fixture
files, directs the first native read, and requests separate build and test
commands. Broad search tools are disabled for this experiment. The patch
scorer and sandbox are shared with the stock run.

- **Gemma 4 E4B — 0/5 to 1/5.** It edited four tasks instead of two and
  passed the two-file feature in 14.5 seconds. The one-line task still
  produced no edits. Levels 3–5 built and failed the behavior checks.
- **North Mini Code — 2/5 to 2/5.** It edited all five tasks instead of two.
  Level 1 took 59.6 seconds and level 2 took 75.5 seconds. Levels 3–5 timed
  out. Level 3 referenced an undefined `settings`, level 4 had a syntax
  error, and level 5 failed the behavior check.

This is one tuned attempt per pair compared with the historical stock run.
The experiment changed the prompt and tool menu together. Its result does
not isolate the effect of either change.
