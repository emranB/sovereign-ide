import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { once } from "node:events";
import { createServer } from "node:http";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { gemmaTiers, ollamaProposal, runParallelRepair } from "../../src/plugins/parallel.mjs";

const challenges = [
  {
    name: "easy: normalize a slug and validate a page size",
    branches: [
      {
        name: "slug", path: "slug.mjs",
        request: "Implement slug(value): lowercase and trim it, convert runs of non-ASCII alphanumeric characters to one hyphen, remove leading and trailing hyphens.",
        starter: "export default function slug(value) { return value; }",
        reference: String.raw`export default function slug(value) { return value.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, ''); }`,
        check: String.raw`assert.equal(fn('  A.__B! '), 'a-b'); assert.equal(fn('---'), '');`,
        hidden: String.raw`assert.equal(fn('...1A   b---Z...'), '1a-b-z'); assert.equal(fn(''), '');`,
      },
      {
        name: "page", path: "page.mjs",
        request: "Implement page(value): return the number only when value is an integer number from 1 through 100, else return 20. Do not coerce strings.",
        starter: "export default function page(value) { return value; }",
        reference: String.raw`export default function page(value) { return Number.isInteger(value) && value >= 1 && value <= 100 ? value : 20; }`,
        check: String.raw`assert.equal(fn(100), 100); assert.equal(fn('10'), 20);`,
        hidden: String.raw`assert.equal(fn(1), 1); assert.equal(fn(101), 20); assert.equal(fn(4.1), 20); assert.equal(fn(null), 20);`,
      },
    ],
  },
  {
    name: "medium: parse inventory records and assemble a stock query",
    branches: [
      {
        name: "parse", path: "parse.mjs",
        request: "Parse pipe-delimited inventory text. Ignore blank lines. Each nonblank line must contain exactly a trimmed nonempty SKU and a nonnegative decimal integer made of digits and within JS safe integer range. Throw on invalid input. Return {sku,qty} records in input order.",
        starter: "export default function parse(text) { return []; }",
        reference: String.raw`export default function parse(text) { return text.split(/\r?\n/).filter(line=>line.trim()).map(line=>{ const [sku,qty,...rest]=line.split('|').map(x=>x.trim()); if(rest.length || !sku || !/^\d+$/.test(qty ?? '') || !Number.isSafeInteger(Number(qty))) throw new Error('Invalid record'); return {sku,qty:Number(qty)}; }); }`,
        check: String.raw`assert.deepEqual(fn(' A | 2\n\nB|0'), [{sku:'A',qty:2},{sku:'B',qty:0}]); assert.throws(()=>fn('A|-1'));`,
        hidden: String.raw`assert.deepEqual(fn('AA|0003\r\nBB|6\n '), [{sku:'AA',qty:3},{sku:'BB',qty:6}]); for(const value of ['A|','|2','A|1.2','A|2|0','A|9007199254740993']) assert.throws(()=>fn(value));`,
      },
      {
        name: "stock", path: "stock.mjs",
        request: "Sum quantities by exact SKU across inventory records. Return [{sku,qty}] sorted lexicographically by SKU. Do not mutate input. Include zero quantity records.",
        starter: "export default function stock(rows) { return rows; }",
        reference: String.raw`export default function stock(rows) { const totals=new Map(); for (const row of rows) totals.set(row.sku,(totals.get(row.sku)??0)+row.qty); return [...totals.keys()].sort().map(sku=>({sku,qty:totals.get(sku)})); }`,
        check: String.raw`assert.deepEqual(fn([{sku:'B',qty:1},{sku:'A',qty:3},{sku:'B',qty:6}]), [{sku:'A',qty:3},{sku:'B',qty:7}]);`,
        hidden: String.raw`assert.deepEqual(fn(Object.freeze([{sku:'__proto__',qty:2},{sku:'Z',qty:0},{sku:'__proto__',qty:4}])), [{sku:'Z',qty:0},{sku:'__proto__',qty:6}]); assert.deepEqual(fn([]), []);`,
      },
      {
        name: "query", path: "query.mjs", context: ["parse.mjs", "stock.mjs"],
        request: "Implement query(text, minimum) by importing default parse from ./parse.mjs and stock from ./stock.mjs. Throw if minimum is not a nonnegative safe integer. Return an array of exactly {sku,qty} records whose summed qty is at least minimum. Do not duplicate parsing or aggregation.",
        starter: "export default function query(text, minimum) { return []; }",
        reference: String.raw`import parse from './parse.mjs'; import stock from './stock.mjs'; export default function query(text, minimum) { if (!Number.isSafeInteger(minimum) || minimum < 0) throw new Error('Invalid threshold'); return stock(parse(text)).filter(row=>row.qty>=minimum); }`,
        check: String.raw`assert.throws(()=>fn('',-1)); assert.match(source, /from\s+['"]\.\/parse.mjs['"]/); assert.match(source, /from\s+['"]\.\/stock.mjs['"]/);`,
        integration: String.raw`assert.deepEqual(fn('C|2\nC|3\nB|0',4), [{sku:'C',qty:5}]);`,
        hidden: String.raw`assert.deepEqual(fn('M|1\nM|4\nA|7\nB|0',5), [{sku:'A',qty:7},{sku:'M',qty:5}]); assert.throws(()=>fn('A|bad',0));`,
      },
    ],
  },
  {
    name: "hard: single-flight lookup, TTL expiry and an integrated cache",
    branches: [
      {
        name: "flight", path: "flight.mjs",
        request: "Implement singleFlight(load), returning run(key). Concurrent calls for the same key return the exact same Promise object (strict equality) and invoke load once. Distinct keys are independent. Remove the pending entry before returning the fulfilled value or rejection, so a later call starts a new load. Convert synchronous throws to rejected promises and allow retry. Do not leave a detached rejected Promise when doing cleanup. The caller handles the rejection of the shared Promise.",
        starter: "export default function singleFlight(load) { return key => Promise.resolve(load(key)); }",
        reference: String.raw`export default function singleFlight(load) { const active=new Map(); return key=>{ if(active.has(key)) return active.get(key); const promise=Promise.resolve().then(()=>load(key)).finally(()=>active.delete(key)); active.set(key,promise); return promise; }; }`,
        check: String.raw`let calls=0; const run=fn(async key=>{calls++;return key;}); const one=run('a'); assert.equal(run('a'),one,'Two pending calls must return the same Promise object by identity'); assert.equal(await one,'a'); assert.equal(calls,1); const leaked=[]; const onLeak=reason=>leaked.push(reason); process.on('unhandledRejection',onLeak); try { let failures=0; const retry=fn(()=>{ failures++; throw Error('retry'); }); await assert.rejects(retry('x')); await assert.rejects(retry('x')); await new Promise(setImmediate); assert.equal(failures,2); assert.equal(leaked.length,0,'The returned Promise rejection is handled by the caller, but a detached cleanup Promise rejected unhandled.'); } finally { process.off('unhandledRejection',onLeak); }`,
        hidden: String.raw`let calls=0; const run=fn(key=>{calls++; if(key==='fail') throw Error('bad'); return key;}); const bad=run('fail'); assert.equal(bad,run('fail')); assert.deepEqual(await Promise.all([run('a'),run('b')]),['a','b']); await assert.rejects(bad); await assert.rejects(run('fail')); await run('a'); assert.equal(calls,5);`,
      },
      {
        name: "ttl", path: "ttl.mjs",
        request: "Implement ttl(clock, duration) returning {get(key),set(key,value),clear(key)}. A get returns {hit:true,value} for an unexpired entry or {hit:false} otherwise. Expire at clock() >= time of set + duration. Preserve cached undefined and false. Clear only the requested key.",
        starter: "export default function ttl(clock, duration) { return {get:()=>({hit:false}),set:()=>{},clear:()=>{}}; }",
        reference: String.raw`export default function ttl(clock,duration){ const entries=new Map(); return {get(key){const item=entries.get(key); if(!item||clock()>=item.until){entries.delete(key);return {hit:false};}return {hit:true,value:item.value};},set(key,value){entries.set(key,{value,until:clock()+duration});},clear(key){entries.delete(key);}}; }`,
        check: String.raw`let now=0; const c=fn(()=>now,10); c.set('x',false); assert.deepEqual(c.get('x'),{hit:true,value:false}); now=10; assert.deepEqual(c.get('x'),{hit:false});`,
        hidden: String.raw`let now=5; const c=fn(()=>now,3); c.set('u',undefined); c.set('b',9); c.clear('b'); assert.deepEqual(c.get('u'),{hit:true,value:undefined}); assert.deepEqual(c.get('b'),{hit:false}); now=8; assert.deepEqual(c.get('u'),{hit:false});`,
      },
      {
        name: "lookup", path: "lookup.mjs", context: ["flight.mjs", "ttl.mjs"],
        request: "Implement createLookup(load,clock,duration) returning async lookup(key). Import singleFlight from ./flight.mjs and ttl from ./ttl.mjs. Check the cache first. On a miss call the single-flight loader, cache successful values including undefined, and never cache rejections.",
        starter: "export default function createLookup(load,clock,duration) { return key => Promise.resolve(load(key)); }",
        reference: String.raw`import singleFlight from './flight.mjs'; import ttl from './ttl.mjs'; export default function createLookup(load,clock,duration){ const cache=ttl(clock,duration); const run=singleFlight(async key=>{const value=await load(key); cache.set(key,value); return value;}); return async key=>{const hit=cache.get(key); return hit.hit ? hit.value : run(key);}; }`,
        check: String.raw`assert.equal(typeof fn(()=>1,()=>0,10),'function'); assert.match(source, /from\s+['"]\.\/flight.mjs['"]/); assert.match(source, /from\s+['"]\.\/ttl.mjs['"]/);`,
        integration: String.raw`let calls=0; const lookup=fn(async key=>{calls++;return key;},()=>0,10); assert.deepEqual(await Promise.all([lookup('z'),lookup('z')]),['z','z']); await lookup('z'); assert.equal(calls,1);`,
        hidden: String.raw`let now=0,calls=0; const lookup=fn(async key=>{calls++; if(key==='bad') throw Error('bad'); return key==='u'?undefined:calls;},()=>now,4); assert.deepEqual(await Promise.all([lookup('x'),lookup('x')]),[1,1]); assert.equal(await lookup('x'),1); now=4; assert.equal(await lookup('x'),2); await lookup('u'); await lookup('u'); await assert.rejects(lookup('bad')); await assert.rejects(lookup('bad')); assert.equal(calls,5);`,
      },
    ],
  },
];

const live = process.env.SOVEREIGN_PARALLEL_LIVE === "1";
const [small, medium, large] = gemmaTiers.map(entry => entry.id);
const wrapper = (path, body) => [
  'import assert from "node:assert/strict";',
  'import { readFileSync } from "node:fs";',
  'import { pathToFileURL } from "node:url";',
  'import { join } from "node:path";',
  'const path = join(process.cwd(), ' + JSON.stringify(path) + ');',
  'const fn = (await import(pathToFileURL(path))).default;',
  'const source = readFileSync(path,"utf8");',
  body,
].join("\n");

for (const [index, challenge] of challenges.entries()) {
  test(challenge.name, async t => {
    const scratch = mkdtempSync(join(tmpdir(), "sovereign-coding-"));
    t.after(() => rmSync(scratch, { recursive: true, force: true }));
    const directory = join(scratch, "checkout");
    mkdirSync(directory);
    const run = (cmd, args, cwd = directory) => execFileSync(cmd, args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    const git = (...args) => run("git", args);
    const staged = join(directory, "notes.txt");
    writeFileSync(staged, "original");
    for (const item of challenge.branches) writeFileSync(join(directory, item.path), item.starter + "\n");
    git("init", "-q");
    git("add", ".");
    git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "Fixture");
    writeFileSync(staged, "staged");
    git("add", "notes.txt");
    writeFileSync(staged, "working");
    const gate = join(scratch, "gate.mjs");
    writeFileSync(gate, 'import { execFileSync } from "node:child_process";\nfor (const file of ' +
      JSON.stringify(challenge.branches.map(b => b.path)) + ') execFileSync(process.execPath, ["--check", file]);\n');
    const plans = {};
    const integrations = [];
    const hiddenChecks = [];
    for (const item of challenge.branches) {
      const publicPath = join(scratch, item.name + "-public.mjs");
      const hiddenPath = join(scratch, item.name + "-hidden.mjs");
      writeFileSync(publicPath, wrapper(item.path, item.check));
      writeFileSync(hiddenPath, wrapper(item.path, item.hidden));
      plans[item.name] = [process.execPath, publicPath];
      hiddenChecks.push(hiddenPath);
      integrations.push(publicPath);
      if (item.integration) {
        const integrationCase = join(scratch, item.name + "-combined.mjs");
        writeFileSync(integrationCase, wrapper(item.path, item.integration));
        integrations.push(integrationCase);
      }
    }
    const integration = join(scratch, "integration.mjs");
    writeFileSync(integration, 'import { execFileSync } from "node:child_process";\nfor (const path of ' +
      JSON.stringify(integrations) + ') execFileSync(process.execPath, [path], { stdio: "inherit" });');
    assert.throws(() => run(process.execPath, [integration]));
    for (const hidden of hiddenChecks) run(process.execPath, ["--check", hidden]);
    const branches = challenge.branches.map(item => ({ name: item.name, request: item.request, files: [item.path], context: item.context ?? [] }));
    const events = [];
    const force = index === 2 && process.env.SOVEREIGN_FORCE_LADDER === "1";
    const forced = [];
    const result = await runParallelRepair({
      directory, scratchHome: scratch, branches, plans,
      checks: { gate: [process.execPath, gate], behavior: [process.execPath, integration] },
      integrationBranch: challenge.branches.find(item => item.integration)?.name,
      providerID: "ollama", model: index === 1 ? medium : small, escalation: index !== 0,
      ...(!live ? { installed: async () => new Set([small, medium, large]) } : {}),
      url: process.env.SOVEREIGN_OLLAMA_URL ?? "http://ollama:11434",
      propose: async input => {
        const item = challenge.branches.find(branch => branch.name === input.task.name);
        if (force && item.name === "flight" && input.model !== large) {
          forced.push(input.model);
          return { files: [{ path: item.path, content: item.starter + "\n" }] };
        }
        if (!live && item.name === "query" && !input.diagnostic) {
          return { files: [{ path: item.path, content: item.reference.replace(
            "return stock(parse(text)).filter(row=>row.qty>=minimum);", "return [];",
          ) }] };
        }
        return live ? ollamaProposal(input) : { files: [{ path: item.path, content: item.reference + "\n" }] };
      },
      report: event => {
        events.push(event);
        if (live) console.log(JSON.stringify({ challenge: index + 1, ...event }));
      },
    });
    assert.equal(result.status, "passed", JSON.stringify(result));
    assert.equal(events.findIndex(event => event.phase !== "attempt"), branches.length);
    if (!live && index === 1) assert.deepEqual(events.filter(event => event.phase === "integration-behavior")
      .map(event => event.passed), [false, true]);
    if (force) {
      assert.deepEqual(forced, [small, small, medium]);
      assert.equal(result.branches.find(branch => branch.branch === "flight").model, large);
    }
    assert.equal(readFileSync(staged, "utf8"), "working");
    assert.equal(git("show", ":notes.txt"), "staged");
    assert.equal(git("worktree", "list", "--porcelain").split("worktree ").length - 1, 1);
    for (const hidden of hiddenChecks) run(process.execPath, [hidden]);
  });
}

for (const failure of ["scope", "integration", "workspace", "check-mutation"]) {
  test("parallel repair preserves workspace on " + failure + " failure", async t => {
    const directory = mkdtempSync(join(tmpdir(), "sovereign-rejection-"));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    const scratchHome = join(directory, ".scratch");
    mkdirSync(scratchHome);
    const files = ["alpha.txt", "beta.txt", "notes.txt"];
    for (const file of files) writeFileSync(join(directory, file), "before\n");
    const git = (...args) => execFileSync("git", args, { cwd: directory, stdio: ["ignore", "pipe", "pipe"] });
    git("init", "-q");
    git("add", ...files);
    git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "Fixture");
    const branches = ["alpha", "beta"].map(name => ({
      name, request: "Update your file", files: [name + ".txt"], context: [],
    }));
    const result = await runParallelRepair({
      directory, scratchHome, branches, model: small, providerID: "ollama", escalation: false,
      checks: {
        gate: ["true"],
        behavior: failure === "check-mutation"
          ? ["sh", "-c", "printf changed > notes.txt && git add notes.txt"]
          : [failure === "integration" ? "false" : "true"],
      },
      plans: { alpha: ["true"], beta: ["true"] },
      propose: async ({ task }) => {
        if (failure === "workspace") writeFileSync(join(directory, "notes.txt"), "concurrent\n");
        const path = failure === "scope" && task.name === "alpha" ? "notes.txt" : task.files[0];
        return { files: [{ path, content: "after\n" }] };
      },
    });
    assert.equal(result.status, { scope: "branch-failed", integration: "integration-failed", workspace: "workspace-changed", "check-mutation": "integration-failed" }[failure]);
    for (const file of files.slice(0, 2)) assert.equal(readFileSync(join(directory, file), "utf8"), "before\n");
    assert.equal(readFileSync(join(directory, "notes.txt"), "utf8"), failure === "workspace" ? "concurrent\n" : "before\n");
    assert.equal(git("worktree", "list", "--porcelain").toString().split("worktree ").length - 1, 1);
  });
}


async function serveOllama(t, handle) {
  const server = createServer((request, response) => {
    void handle(request, response).catch(error => response.destroy(error));
  });
  server.listen(0, "127.0.0.1");
  t.after(() => new Promise(resolve => server.close(resolve)));
  await once(server, "listening");
  return "http://127.0.0.1:" + server.address().port;
}

function requestProposal(url, signal) {
  return ollamaProposal({
    url, signal, apiKey: "fixture", model: large,
    task: { request: "Edit demo", files: ["demo.mjs"] }, files: { "demo.mjs": null }, diagnostic: "",
  });
}

test("Ollama proposals use streaming and decode a split UTF-8 response", async t => {
  const expected = { files: [{ path: "demo.mjs", content: "export const value = 'café';\n" }] };
  const content = JSON.stringify(expected);
  const wire = [JSON.stringify({ message: { content: content.slice(0, 33) }, done: false }),
    JSON.stringify({ message: { content: content.slice(33) }, done: false }),
    JSON.stringify({ message: { content: "" }, done: true, done_reason: "stop" })].join("\n");
  const bytes = Buffer.from(wire);
  const split = bytes.indexOf(0xc3) + 1;
  assert.ok(split > 0);
  const url = await serveOllama(t, async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    assert.equal(request.url, "/proxy/api/chat");
    assert.equal(request.headers.authorization, "Bearer fixture");
    assert.equal(JSON.parse(Buffer.concat(chunks)).stream, true);
    response.write(bytes.subarray(0, split));
    await wait(15);
    response.write(bytes.subarray(split, split + 7));
    await wait(15);
    response.end(bytes.subarray(split + 7));
  });
  assert.deepEqual(await requestProposal(url + "/proxy/v1"), expected);
});

test("Ollama proposals reject disconnects, model errors, and generation limits", async t => {
  const complete = { message: { content: '{"files":[]}' } };
  const cases = [
    [{ ...complete, done: false }, /disconnected before completing/],
    [{ error: "runner exited" }, /runner exited/],
    [{ ...complete, done: true, done_reason: "length" }, /generation limit/],
  ];
  let next = 0;
  const url = await serveOllama(t, async (request, response) => {
    request.resume();
    response.end(JSON.stringify(cases[next++][0]) + "\n");
  });
  for (const [, error] of cases) await assert.rejects(requestProposal(url), error);
});

test("Ollama proposals can be canceled while waiting for headers", async t => {
  const controller = new AbortController();
  let arrived;
  const queued = new Promise(resolve => { arrived = resolve; });
  const url = await serveOllama(t, async request => {
    request.resume();
    arrived();
  });
  const canceled = assert.rejects(requestProposal(url, controller.signal), { name: "AbortError" });
  await queued;
  controller.abort();
  await canceled;
});

test("parallel repair gates behavior on the contract and skips an unchanged failed candidate", async t => {
  const root = mkdtempSync(join(tmpdir(), "sovereign-parallel-feedback-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const directory = join(root, "checkout");
  mkdirSync(directory);
  const git = (...args) => execFileSync("git", args, { cwd: directory, stdio: "pipe" });
  for (const name of ["alpha", "beta"]) writeFileSync(join(directory, name + ".txt"), "before\n");
  git("init", "-q");
  git("add", ".");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "Fixture");

  const mark = join(root, "checks");
  const contract = [process.execPath, "-e", [
    "const fs = require('node:fs');",
    "fs.appendFileSync(process.argv[1], 'contract\\n');",
    "if (fs.readFileSync('alpha.txt', 'utf8') !== 'correct\\n') {",
    "console.error('Accepted jobs did not drain after close.');",
    "process.exitCode = 1;",
    "}",
  ].join(" "), mark];
  const behavior = [process.execPath, "-e", "require('node:fs').appendFileSync(process.argv[1], 'behavior\\n');", mark];
  const ok = [process.execPath, "-e", "void 0"];
  const branches = ["alpha", "beta"].map(name => ({ name, request: "Edit your file", files: [name + ".txt"], context: [] }));
  const events = [];
  const models = new Set([small, medium, large]);
  const result = await runParallelRepair({
    directory, scratchHome: root, branches, model: small, providerID: "ollama", escalation: true,
    checks: { gate: ok, behavior: ok }, plans: { alpha: behavior, beta: ok }, contracts: { alpha: contract },
    installed: async () => models,
    propose: async ({ task, model, diagnostic }) => {
      if (task.name === "beta") return { files: [{ path: "beta.txt", content: "correct\n" }] };
      if (model !== small) assert.match(diagnostic, /Accepted jobs did not drain/);
      if (model === medium) return { files: [{ path: "beta.txt", content: "out of scope\n" }] };
      if (model === large) assert.match(diagnostic, /Proposed path "beta.txt" is outside this branch. Allowed paths: alpha.txt/);
      return { files: [{ path: "alpha.txt", content: model === large ? "correct\n" : "incorrect\n" }] };
    },
    report: event => events.push(event),
  });
  assert.equal(result.status, "passed", JSON.stringify(result));
  assert.equal(readFileSync(mark, "utf8"), "contract\ncontract\nbehavior\n");
  assert.deepEqual(events.filter(event => event.branch === "alpha" && event.phase === "failed").map(event => event.reason),
    ["verification", "unchanged", "worker-error"]);
  assert.deepEqual(result.branches, [{ branch: "alpha", model: large }, { branch: "beta", model: small }]);
});
