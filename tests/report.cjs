// Correlate each complete desktop run with Ollama's single-slot decode timings.
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");

const [resultFile, engineFile] = process.argv.slice(2);
if (!resultFile || !engineFile) throw Error("Usage: node tests/report.cjs <results.jsonl> <ollama log>");
const read = file => readFileSync(file, "utf8").trim().split(/\r?\n/);
const cases = read(resultFile).map(line => JSON.parse(line));
const matches = read(engineFile).flatMap(line => {
  const record = line.match(/^(\S+).*?\|\s+eval time\s*=\s*([\d.]+) ms\s*\/\s*(\d+) tokens/);
  return record ? [{ at: Date.parse(record[1]), milliseconds: Number(record[2]), tokens: Number(record[3]) }] : [];
});
for (const record of cases) {
  const start = Date.parse(record.startedAt);
  const end = Date.parse(record.finishedAt);
  const timing = matches.filter(row => row.at >= start && row.at <= end);
  const log = join(record.artifacts, "data", "kilo", "log", "opencode.log");
  const models = read(log).flatMap(line => {
    const match = line.match(/message=stream providerID=ollama modelID=(\S+)/);
    return match ? [match[1]] : [];
  });
  const totals = {};
  const recorded = Object.values(record.models).reduce((sum, data) => sum + data.measured, 0);
  if (timing.length === models.length && timing.length === recorded) {
    for (const [index, model] of models.entries()) {
      const row = totals[model] ??= {tokens: 0, milliseconds: 0};
      row.tokens += timing[index].tokens;
      row.milliseconds += timing[index].milliseconds;
    }
  }
  const summary = Object.fromEntries(Object.entries(record.models).map(([model, data]) => {
    const row = totals[model];
    // Count agreement catches missing log lines, stray traffic, and ambiguous timing matches.
    const rate = row?.tokens === data.output && row.milliseconds > 0
      ? Number((row.tokens * 1000 / row.milliseconds).toFixed(2))
      : null;
    return [model, { requests: data.requests, inputTokens: data.input, outputTokens: data.output,
      tokensPerSecond: rate, meanFirstOutputSeconds: data.measured ? Number((data.firstTokenSeconds / data.measured).toFixed(2)) : null }];
  }));
  assert(record.baselineTree, "Expected a recorded starter tree");
  console.log(JSON.stringify({
    family: record.family, test: record.test, status: record.status,
    baselineTree: record.baselineTree, seconds: record.seconds, gradingSeconds: record.gradingSeconds,
    wallSeconds: (end - start) / 1000,
    models: summary, changed: record.changed, followedTabs: record.followedTabs,
    terminalError: record.terminalError, scopeViolations: record.scopeViolations,
  }));
}
