import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { closeSync, openSync, readSync, statSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { once } from "node:events";
import { createServer } from "node:http";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { failedTestWatchdog, workerCheckEvidence, gemmaTiers, ollamaProposal, runParallelRepair, validateProposal, checkedRepairLine, checkedRepairTarget, RejectedAnchor } from "../../src/plugins/parallel.mjs";

test("a parser line proposal is bound to the checked source, location and scope", () => {
  const files={"module.js":"// keep\r\n  if (okay)) return 1;\r\n// also keep\n"};
  const paths=["module.js"];
  const check={snapshot:"s",contract:{failure:"SyntaxError: Unexpected token ')'",parser:{source:"  if (okay)) return 1;",caret:"           ^"},sites:[{file:"module.js",line:2}]}};
  const recovery={currentCandidate:"s",latestCheck:check};
  const target=checkedRepairLine(recovery,files,paths);
  const response={files:[{path:"module.js",line:2,replacementLine:"  if (okay) return 1;"}]};
  assert.equal(validateProposal(response,paths,files,true,undefined,target)[0].content,"// keep\r\n  if (okay) return 1;\r\n// also keep\n");
  assert.equal(checkedRepairLine({...recovery,currentCandidate:"new"},files,paths),undefined);
  assert.equal(checkedRepairLine(recovery,files,["other.js"]),undefined);
  assert.throws(()=>validateProposal(response,paths,{"module.js":"// changed\nother\n"},true,undefined,target),/changed/);
  assert.throws(()=>validateProposal({files:[{...response.files[0],line:3}]},paths,files,true,undefined,target),/checked source location/);
});

test("an ambiguous runtime edit is narrowed only to its checked occurrence in an editable file", () => {
  const files = {"module.js":"  source();\nother();\n  source();"};
  const paths = ["module.js"];
  const rejectedEdit = {path:"module.js",oldString:"source();",reason:"matches multiple locations"};
  const contract = {failure:"source is not defined",sites:[{file:"module.js",line:3,text:"source();"}]};
  const recovery = {currentCandidate:"s",latestCheck:{snapshot:"s",contract},rejectedEdit};
  const line = checkedRepairLine(recovery, files, paths);
  assert.equal(line.kind,"ambiguous edit");
  assert.equal(validateProposal({files:[{path:"module.js",line:3,replacementLine:"  input();"}]},paths,files,true,rejectedEdit,line)[0].content,
    "  source();\nother();\n  input();");
  assert.equal(checkedRepairLine({...recovery,rejectedEdit:{...rejectedEdit,oldString:"other();"}}, files, paths),undefined);
  assert.equal(checkedRepairLine(recovery,files,[]),undefined);
});

test("an EOF repair preserves the prefix and binds a bounded suffix in the checked snapshot", () => {
  const src = Array.from({length:23}, (_, i) => "// line " + i).join("\r\n") + "\r\nif (ok) {";
  const files = {"unit.js": src}, paths = ["unit.js"];
  const recovery = {currentCandidate:"same",latestCheck:{snapshot:"same",contract:{endOfInput:{file:"unit.js",line:25},failure:"SyntaxError: Unexpected end of input"}}};
  const tail = checkedRepairTarget(recovery, files, paths);
  assert.equal(tail.kind, "end of input");
  assert(tail.startLine > 1);
  const file = {path:"unit.js",startLine:tail.startLine,endLine:tail.endLine,replacementText:tail.original+"\n}"};
  assert.equal(validateProposal({files:[file]},paths,files,true,undefined,tail)[0].content, src+"\r\n}");
  assert.throws(()=>validateProposal({files:[{...file,startLine:1}]},paths,files,true,undefined,tail),/exactly/);
  assert.throws(()=>validateProposal({files:[file]},paths,{"unit.js":src+" changed"},true,undefined,tail),/changed/);
  assert.equal(checkedRepairTarget({...recovery,currentCandidate:"later"},files,paths),undefined);
  assert.equal(checkedRepairTarget(recovery,files,[]),undefined);
});

test("a read-only anchor can be corrected by selecting a bounded region of the editable candidate", () => {
  const path = "app.js";
  const files = {[path]:"one\r\ntwo\r\nthree\r\n", "check.js":"expected"};
  const recovery = {currentCandidate:"same", latestCheck:{snapshot:"same",contract:{failure:"wrong value", sites:[]}},
    rejectedEdit:{path,reason:"was missing",references:[{path:"check.js",line:1}]}};
  const target = checkedRepairTarget(recovery,files,[path]);
  assert.equal(target.kind,"source selection");
  const file = {path,startLine:2,lineCount:1,replacementText:"new\nline"};
  const apply = (row, source=files) => validateProposal({files:[row]},[path],source,true,recovery.rejectedEdit,target)[0].content;
  assert.equal(apply(file),"one\r\nnew\r\nline\r\nthree\r\n");
  assert.equal(apply({...file,replacementText:""}),"one\r\nthree\r\n");
  for (const invalid of [{startLine:0},{lineCount:27},{lineCount:0},{endLine:3},{content:"overwrite"},{path:"check.js"}])
    assert.throws(()=>apply({...file,...invalid}));
  assert.throws(()=>apply(file,{...files,[path]:"new source"}));
});

test("a public assertion focuses the first repair on editable sources and observed call literals", () => {
  const files={"unit.js":"function open(type) {\n  if (type === 'memo') return 4;\n}",
    "view.js":"show(result);", "check.js":"const got = open('memo');\nassert.equal(got, 7);"};
  const paths=["unit.js","view.js"];
  const recovery={focusPublicCheck:true,currentCandidate:"checked",latestCheck:{snapshot:"checked",
    contract:{failure:"Expected values to be strictly equal: 4 !== 7",sites:[{file:"check.js",line:1,text:"const got = open('memo');"}]}}};
  const target=checkedRepairTarget(recovery,files,paths);
  assert.equal(target.kind,"public source selection");
  assert.deepEqual(target.sources.map(s=>s.path),paths);
  assert.deepEqual(target.matches,[{path:"unit.js",line:2,literals:["memo"]}]);
  const edit={path:"unit.js",regions:[{startLine:2,lineCount:1,replacementText:"  if (type === 'memo') return 7;"}]};
  assert.equal(validateProposal({files:[edit]},paths,files,true,undefined,target)[0].content,files["unit.js"].replace("4","7"));
  assert.throws(()=>validateProposal({files:[{...edit,path:"check.js"}]},paths,files,true,undefined,target));
  assert.throws(()=>validateProposal({files:[{...edit,regions:[...edit.regions,...edit.regions]}]},paths,files,true,undefined,target));
  assert.throws(()=>validateProposal({files:[edit]},paths,{...files,"unit.js":"changed"},true,undefined,target));
  assert.equal(checkedRepairTarget({...recovery,currentCandidate:"newer"},files,paths),undefined);
});

test("missing worker anchors require a different proposal on just the rejected file", () => {
  const files = {"x.js":"current","y.js":"other","public-check.js":"a\nabsent"};
  const paths = ["x.js", "y.js"];
  const change = (path, oldString) => ({files:[{path,edits:[{oldString,newString:"corrected"}]}]});
  let rejected;
  assert.throws(() => validateProposal(change("x.js","absent"), paths, files, true), e => {
    if (!(e instanceof RejectedAnchor)) return false;
    rejected = e.rejectedEdit;
    return rejected.path === "x.js" && rejected.oldString === "absent" && rejected.sha256.length === 64 &&
      rejected.references[0].path === "public-check.js" && rejected.references[0].line === 2;
  });
  assert.throws(() => validateProposal(change("x.js","absent"), paths, files, true, rejected), /complete corrected content/);
  assert.equal(validateProposal({files:[{path:"x.js",content:"repaired"}]}, paths, files, true, rejected)[0].content, "repaired");
  assert.equal(validateProposal(change("y.js","other"), paths, files, true, rejected)[0].content, "corrected");
});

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
    const success = [process.execPath, "-e", "process.exit(0)"];
    const result = await runParallelRepair({
      directory, scratchHome, branches, model: small, providerID: "ollama", escalation: false,
      checks: {
        gate: success,
        behavior: failure === "check-mutation"
          ? [process.execPath, "-e", 'require("node:fs").writeFileSync("notes.txt", "changed"); require("node:child_process").execFileSync("git", ["add", "notes.txt"]);']
          : failure === "integration" ? [process.execPath, "-e", "process.exit(1)"] : success,
      },
      plans: { alpha: success, beta: success },
      propose: async ({ task }) => {
        if (failure === "workspace") writeFileSync(join(directory, "notes.txt"), "concurrent\n");
        const path = failure === "scope" && task.name === "alpha" ? "notes.txt" : task.files[0];
        return { files: [{ path, content: "after\n" }] };
      },
    });
    assert.equal(result.status, { scope: "branch-failed", integration: "integration-failed", workspace: "workspace-changed", "check-mutation": "integration-failed" }[failure]);
    if (failure === "check-mutation") assert.match(result.diagnostic, /modified the candidate or its index[\s\S]*Check exited successfully\. Complete output/);
    for (const file of files.slice(0, 2)) assert.equal(readFileSync(join(directory, file), "utf8"), "before\n");
    assert.equal(readFileSync(join(directory, "notes.txt"), "utf8"), failure === "workspace" ? "concurrent\n" : "before\n");
    assert.equal(git("worktree", "list", "--porcelain").toString().split("worktree ").length - 1, 1);
  });
}


test("isolated repair preserves dirty paths and handles a CRLF checkout", async t => {
  const directory = mkdtempSync(join(tmpdir(), "sovereign-windows-lines-"));
  t.after(() => rmSync(directory, {recursive: true, force: true}));
  const git = (...args) => execFileSync("git", args, {cwd: directory, stdio: ["ignore", "pipe", "pipe"]});
  git("init", "-q");
  git("config", "core.autocrlf", "true");
  for (const file of ["alpha.txt", "beta.txt", "notes.txt"]) writeFileSync(join(directory, file), "before\r\n");
  git("add", ".");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "Fixture");
  writeFileSync(join(directory, "notes.txt"), "keep my edit\r\n");
  const branches = ["alpha", "beta"].map(name => ({
    name, request: "Update your file", files: [name + ".txt"], context: [],
  }));
  const check = [process.execPath, "-e", "process.exit(0)"];
  const options = {
    directory, scratchHome: tmpdir(), branches, model: small, providerID: "ollama", escalation: false,
    checks: {gate: check, behavior: check},
    plans: {alpha: check, beta: check},
    propose: async ({task}) => ({files: [{path: task.files[0], content: "after\n"}]}),
  };
  writeFileSync(join(directory, "alpha.txt"), "user's own edit\r\n");
  await assert.rejects(runParallelRepair(options), /clean checkout of the claimed path/);
  assert.equal(readFileSync(join(directory, "alpha.txt"), "utf8"), "user's own edit\r\n");
  git("restore", "--worktree", "--", "alpha.txt");
  assert.equal((await runParallelRepair(options)).status, "passed");
  assert.equal(readFileSync(join(directory, "alpha.txt"), "utf8").trimEnd(), "after");
  assert.equal(readFileSync(join(directory, "beta.txt"), "utf8").trimEnd(), "after");
  assert.equal(readFileSync(join(directory, "notes.txt"), "utf8"), "keep my edit\r\n");
  assert.equal(git("worktree", "list", "--porcelain").toString().split("worktree ").length - 1, 1);
});


test("retain a verified worker patch and combine it with a repaired parent candidate", async t => {
  const directory = mkdtempSync(join(tmpdir(), "sovereign-retained-"));
  t.after(() => rmSync(directory, {recursive: true, force: true}));
  const git = (...args) => execFileSync("git", args, {cwd: directory, stdio: ["ignore", "pipe", "pipe"]});
  const files = ["api.txt", "browser.txt", "notes.txt"];
  git("init", "-q");
  git("config", "core.autocrlf", "true");
  for (const file of files) writeFileSync(join(directory, file), "before\r\n");
  git("add", ...files);
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "Fixture");
  const branches = ["api", "browser"].map(name => ({
    name, request: "Update your file", files: [name + ".txt"], context: [],
  }));
  const verify = (...paths) => [process.execPath, "-e",
    "const fs = require('node:fs'); if (process.argv.slice(1).some(p => fs.readFileSync(p,'utf8').trim() !== 'after')) process.exit(1)", ...paths];
  const options = {
    directory, scratchHome: tmpdir(), branches, model: small, providerID: "ollama", escalation: false,
    checks: {gate: verify("api.txt", "browser.txt"), behavior: verify("api.txt", "browser.txt")},
    plans: {api: verify("api.txt"), browser: verify("browser.txt")},
  };
  let retained;
  const first = await runParallelRepair({
    ...options,
    propose: async ({task}) => ({files: [{path: task.files[0], content: task.name === "browser" ? "after\n" : "wrong\n"}]}),
    retain: entries => { retained = entries; },
  });
  assert.equal(first.status, "branch-failed");
  assert.deepEqual(retained.map(entry => entry.branch), ["browser"]);
  assert.equal(readFileSync(join(directory, "browser.txt"), "utf8"), "before\r\n");
  const resume = {
    ...options, retained,
    propose: async () => { assert.fail("Resuming a parent candidate should not call a model"); },
  };
  assert.equal((await runParallelRepair(resume)).status, "branch-failed");
  writeFileSync(join(directory, "api.txt"), "after\n");
  writeFileSync(join(directory, "notes.txt"), "user edit\n");
  writeFileSync(join(directory, "browser.txt"), "user browser edit\n");
  assert.equal((await runParallelRepair(resume)).status, "workspace-changed");
  assert.equal(readFileSync(join(directory, "browser.txt"), "utf8"), "user browser edit\n");
  git("restore", "--worktree", "--", "browser.txt");
  assert.equal((await runParallelRepair(resume)).status, "passed");
  assert.deepEqual(files.map(file => readFileSync(join(directory, file), "utf8").trimEnd()), ["after", "after", "user edit"]);
  assert.equal(git("worktree", "list", "--porcelain").toString().split("worktree ").length - 1, 1);
});

test("restarted workers check changed scopes read-only and apply only verified independent changes", async t => {
  for (const result of ["passed", "parent-failed", "concurrent", "integration-failed", "all-changed"]) {
    await t.test(result, async t => {
      const directory = mkdtempSync(join(tmpdir(), "parallel-restart-"));
      t.after(() => rmSync(directory, { recursive: true, force: true }));
      const git = (...args) => execFileSync("git", args, {cwd: directory});
      const put = (name, contents) => writeFileSync(join(directory, name + ".txt"), contents);
      for (const name of ["meter", "scale"]) put(name, "initial");
      git("init", "-q");
      git("add", ".");
      git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "Base");
      put("meter", "staged parent change");
      git("add", "meter.txt");
      const working = result === "parent-failed" ? "still failing" : "verified parent change";
      put("meter", working);
      if (result === "all-changed") put("scale", "calibrated");
      const check = (path, value) => [process.execPath, "-e",
        "process.exit(require('fs').readFileSync(process.argv[1],'utf8') === process.argv[2] ? 0 : 1)", path, value];
      const events = [], proposed = [];
      let retained = [];
      const state = await runParallelRepair({
        directory, scratchHome: tmpdir(), model: small, providerID: "ollama", protectChangedScopes: true,
        branches: ["meter", "scale"].map(name => ({name, files: [name + ".txt"], request: "Calibrate the module", context: []})),
        plans: {meter: check("meter.txt", "verified parent change"), scale: check("scale.txt", "calibrated")},
        checks: {gate: check("meter.txt", "verified parent change"), behavior: check("scale.txt", result === "integration-failed" ? "impossible" : "calibrated")},
        integrationBranch: "meter",
        report: event => events.push(event),
        retain: entries => { retained = entries; },
        propose: async ({ task }) => {
          proposed.push(task.name);
          if (result === "concurrent") put("meter", "newer parent change");
          return {files: [{path: task.files[0], content: "calibrated"}]};
        },
      });
      assert.deepEqual(proposed, result === "all-changed" ? [] : ["scale"]);
      assert.equal(git("show", ":meter.txt").toString(), "staged parent change");
      assert.equal(readFileSync(join(directory, "meter.txt"), "utf8"), result === "concurrent" ? "newer parent change" : working);
      const expected = {passed: "passed", "parent-failed": "branch-failed", concurrent: "workspace-changed",
        "integration-failed": "integration-failed", "all-changed": "workspace-changed"};
      assert.equal(state.status, expected[result]);
      assert.equal(events.filter(e => e.phase === "applied").length, result === "passed" ? 1 : 0);
      assert.deepEqual(retained.map(e => e.branch), result === "parent-failed" ? ["scale"] : []);
      assert.equal(readFileSync(join(directory, "scale.txt"), "utf8"), ["passed", "all-changed"].includes(result) ? "calibrated" : "initial");
    });
  }
});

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

test("adaptive isolated proposal retries only confirmed reasoning cutoffs and retains the branch contract", async t => {
  const wire = [];
  const first = "Compare both public checks before editing.";
  const second = "Another unfinished analysis.";
  const proposal = { files: [{ path: "demo.mjs", content: "export const value = 2;" }] };
  const url = await serveOllama(t, async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    wire.push(JSON.parse(Buffer.concat(chunks)));
    const thought = [first, second][wire.length - 1];
    response.end(JSON.stringify(thought
      ? { message: { thinking: thought, content: '{"files":[{"path":"partial' }, done: true, done_reason: "length" }
      : { message: { content: JSON.stringify(proposal) }, done: true, done_reason: "stop" }));
  });
  const notices = [];
  const options = { url, model: large, think: true, thinkingPolicy: {}, onCutoff: reason => notices.push(reason),
    task: { request: "Fix demo", files: ["demo.mjs"] }, files: { "demo.mjs": "old" },
    diagnostic: "check failed", recovery: { planRevision: "previous-plan" } };
  assert.deepEqual(await ollamaProposal(options), proposal);
  assert.deepEqual(await ollamaProposal(options), proposal);
  assert.deepEqual(wire.map(row => [row.think, row.options.num_predict]), [[true,4096],[true,4096],[false,3072],[false,3072]]);
  assert.deepEqual(notices, ["continue-thinking","complete-proposal"]);
  assert.deepEqual(wire[1].messages[2], {role: "assistant", thinking: first, content: '{"files":[{"path":"partial'});
  for (const row of wire) {
    assert.deepEqual(row.messages.slice(0, 2), wire[0].messages);
    assert.deepEqual(row.format, wire[0].format);
    assert.doesNotMatch(JSON.stringify(row), /Another unfinished analysis/);
  }
  for (const row of wire.slice(2)) assert.equal(row.messages.some(message => message.thinking), false);
});

test("continues exact worker JSON through multiple visible fragments without rewriting earlier files", async t => {
  const home = mkdtempSync(join(tmpdir(), "worker-fragments-"));
  t.after(() => rmSync(home, {recursive: true, force: true}));
  let first = JSON.stringify({files: [{path: "left.txt", content: "completed 🧪\n"}, {path: "right.txt", content: "line "}]}).slice(0, -4);
  let paths = ["left.txt", "right.txt"];
  const captured = process.env.SOVEREIGN_WORKER_FRAGMENT_RECEIPT;
  if (captured) {
    first = readFileSync(captured, "utf8").trim().split("\n").map(line => JSON.parse(line).message?.content ?? "").join("");
    const path = /^\{"files":\[\{"path":("(?:[^"\\]|\\.)*")/.exec(first);
    assert.ok(path, "a recorded cutoff must have entered a file body");
    paths = [JSON.parse(path[1])];
  }
  const pieces = [first, "record", "\\u0", "020résumé ", "finished", '"}]}'];
  const expected = JSON.parse(pieces.join(""));
  const requests = [], receipts = [], raw = [];
  const url = await serveOllama(t, async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const call = JSON.parse(Buffer.concat(chunks));
    const step = requests.length;
    const prior = pieces.slice(0, step).join("");
    const cursor = Array.from(prior).slice(-128).join("");
    requests.push(call);
    if (step) {
      assert.equal(call.format, undefined);
      assert.equal(call.messages[1].content, requests[0].messages[1].content);
      assert.ok(call.messages.at(-1).content.endsWith("\n" + cursor));
      assert.ok(call.messages.at(-1).content.includes("byte " + Buffer.byteLength(prior) + "."));
    }
    const finish = [2, pieces.length - 1].includes(step) ? "stop" : "length";
    const body = JSON.stringify({message: {content: cursor + pieces[step]}, done: true, done_reason: finish,
      prompt_eval_count: 23500, eval_count: 100});
    raw.push(body);
    response.end(body);
  });
  const result = await ollamaProposal({url, model: medium, think: true, thinkingPolicy: {}, contextWindow: 32768,
    receiptHome: home, onReceipt: receipt => receipts.push(receipt), task: {request: "Complete the two adapters", files: paths},
    files: Object.fromEntries(paths.map(path => [path, "unchanged"])), diagnostic: ""});
  assert.deepEqual(result, expected);
  assert.equal(requests.length, pieces.length);
  assert.ok(requests.every(call => call.options.num_ctx === 32768 && call.options.num_predict === 4096 && call.think));
  assert.deepEqual(receipts.map(r => r.jsonComplete), [false, false, false, false, false, true]);
  for (const [i, receipt] of receipts.entries()) assert.equal(readFileSync(receipt.outputPath, "utf8"), raw[i]);
});

test("an invalid continuation cursor preserves every receipt and refuses unconfirmed worker bytes", async t => {
  const home = mkdtempSync(join(tmpdir(), "worker-cursor-"));
  t.after(() => rmSync(home, {recursive: true, force: true}));
  const requests = [], receipts = [];
  const url = await serveOllama(t, async (request, response) => {
    const bytes = [];
    for await (const chunk of request) bytes.push(chunk);
    requests.push(JSON.parse(Buffer.concat(bytes)));
    const first = requests.length === 1;
    response.end(JSON.stringify({message: {content: first ? '{"files":[{"path":"sample.txt","content":"original' : 'an unrelated restart'},
      done: true, done_reason: first ? "length" : "stop"}));
  });
  await assert.rejects(ollamaProposal({url, model: medium, think: true, thinkingPolicy: {}, receiptHome: home,
    task: {request: "Complete sample", files: ["sample.txt"]}, files: {"sample.txt": "original"}, onReceipt: r => receipts.push(r)}),
    /no progress at UTF-8 byte/);
  assert.deepEqual(requests.map(r => r.think), [true, true, false]);
  assert.ok(receipts.every(r => r.transportComplete && !r.jsonComplete && statSync(r.outputPath).size === r.outputBytes));
});

test("an assembled proposal is still rejected atomically when a later file crosses ownership", async t => {
  const directory = mkdtempSync(join(tmpdir(), "worker-fragment-scope-"));
  t.after(() => rmSync(directory, {recursive: true, force: true}));
  const git = (...args) => execFileSync("git", args, {cwd: directory, stdio: "ignore"});
  for (const filename of ["left", "right", "outside"]) writeFileSync(join(directory, filename), "original");
  git("init", "-q"); git("add", ".");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "Base");
  const events = [];
  const url = await serveOllama(t, async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks));
    const [path] = JSON.parse(body.messages[1].content).allowedPaths;
    const prefix = '{"files":[{"path":"left","content":"candidate';
    const partial = path === "left" && !!body.format;
    const content = path === "right" ? JSON.stringify({files:[{path, content:"right candidate"}]})
      : partial ? prefix : prefix + '"},{"path":"outside","content":"unowned"}]}';
    response.end(JSON.stringify({message:{content}, done:true, done_reason:partial ? "length" : "stop"}));
  });
  const ok = [process.execPath, "-e", "process.exit(0)"];
  const result = await runParallelRepair({directory, scratchHome: tmpdir(), url, providerID: "ollama", model: small,
    escalation: false, branches:["left","right"].map(name => ({name, request:"Update the assigned file", files:[name],context:[]})),
    plans:{left:ok,right:ok},checks:{gate:ok,behavior:ok},report:event=>events.push(event)});
  assert.equal(result.status, "branch-failed");
  assert.match(result.branches.find(branch => branch.branch === "left").diagnostic, /outside this branch/);
  assert.ok(events.some(event => event.phase === "proposal-cutoff" && event.reason === "continue-proposal"));
  assert.ok(!events.some(event => event.phase === "applied"));
  for (const name of ["left", "right", "outside"]) assert.equal(readFileSync(join(directory, name), "utf8"), "original");
});

test("an isolated branch applies and verifies only its complete response after bounded thinking", async t => {
  const directory = mkdtempSync(join(tmpdir(), "parallel-cutoff-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", args, {cwd: directory, stdio: "ignore"});
  git("init", "-q");
  for (const file of ["a", "b"]) writeFileSync(join(directory, file), "starter");
  git("add", ".");
  git("-c","user.name=Fixture","-c","user.email=fixture@example.invalid","commit","-qm","Initial");
  const wire = [];
  const events = [];
  const url = await serveOllama(t, async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks));
    const file = JSON.parse(body.messages[1].content).allowedPaths[0];
    const attempt = wire.filter(row => row.file === file).length;
    wire.push({file, think: body.think, budget:body.options.num_predict});
    const incomplete = file === "a" && [1,2].includes(attempt);
    const message = incomplete ? { thinking: "Inspect the current contract.", content: '{"files":[{"path":"b","content":"partial' } :
      { content: JSON.stringify({files:[{path:file,content:file === "a" && attempt === 0 ? "fails" : "fixed"}]}) };
    response.end(JSON.stringify({message,done:true,done_reason:incomplete ? "length" : "stop"}));
  });
  const command = file => [process.execPath, "-e", "process.exit(require('fs').readFileSync(process.argv[1],'utf8')==='fixed'?0:1)",file];
  const results = await runParallelRepair({thinkModeEnabled:()=>true,directory,scratchHome:tmpdir(),url,providerID:"ollama",model:small,escalation:false,
    branches:["a","b"].map(file=>({name:file,files:[file],context:[],request:"Repair " + file})),
    plans:{a:command("a"), b:command("b")},checks:{gate:command("a"),behavior:command("b")},report:event=>events.push(event)});
  assert.equal(results.status,"passed",JSON.stringify(results));
  assert.deepEqual(wire.filter(row=>row.file==="a").map(row=>[row.think,row.budget]),[[false,3072],[true,4096],[true,4096],[false,3072]]);
  assert.deepEqual(wire.filter(row=>row.file==="b").map(row=>row.think),[false]);
  const cutoffs=events.filter(event=>event.phase==="proposal-cutoff");
  assert.deepEqual(cutoffs.map(event=>event.reason),["continue-thinking","complete-proposal"]);
  assert.ok(cutoffs[0].snapshot && cutoffs[0].snapshot===cutoffs[1].snapshot);
  for (const file of ["a","b"]) assert.equal(readFileSync(join(directory,file),"utf8"),"fixed");
});

test("isolated cutoffs respect explicit thinking, available context and real stream completion", async t => {
  const requests = [];
  let next = { done: true, done_reason: "length", message: { thinking: "old thought" } };
  const url = await serveOllama(t, async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks));
    requests.push(body);
    response.end(JSON.stringify(next));
    if (next.prompt_eval_count) next = {done:true,done_reason:"stop",message:{content:'{"files":[{"path":"x","content":"ok"}]}'}};
  });
  const options = { url, model: small, think: true, task: { request: "Repair", files: ["x"] }, files: { x: "old" } };
  await assert.rejects(ollamaProposal(options), /generation limit/);
  assert.equal(requests.length,1);
  assert.equal(requests[0].options.num_predict,3072);
  next = { done: false, message: {thinking:"disconnect"} };
  await assert.rejects(ollamaProposal({...options,thinkingPolicy:{}}), /disconnected/);
  next = {done:true, done_reason:"length",prompt_eval_count:200,message:{content:'{"files":['}};
  assert.equal((await ollamaProposal({...options,thinkingPolicy:{}})).files[0].content,"ok");
  assert.equal(requests.length,4);
  assert.equal(requests[3].messages[2].content,'{"files":[');
  next = { done:true, done_reason:"length",prompt_eval_count:7400,message:{thinking:"long thought ".repeat(800)} };
  const notices = [];
  const value = await ollamaProposal({...options,thinkingPolicy:{},onCutoff:reason=>notices.push(reason)});
  assert.equal(value.files[0].content,"ok");
  assert.deepEqual(notices,["continuation-exceeds-context"]);
  assert.equal(requests.length,6);
  assert.equal(requests[5].think,false);
  assert.equal(requests[5].messages.some(message=>message.thinking),false);
  assert.deepEqual(requests[5].messages.slice(0,2),requests[4].messages);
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
  const thinking = [];
  const models = new Set([small, medium, large]);
  const result = await runParallelRepair({
    directory, scratchHome: root, branches, model: small, providerID: "ollama", escalation: true, thinkModeEnabled:()=>true,
    checks: { gate: ok, behavior: ok }, plans: { alpha: behavior, beta: ok }, contracts: { alpha: contract },
    installed: async () => models,
    propose: async ({ task, model, diagnostic, think }) => {
      if (task.name === "beta") return { files: [{ path: "beta.txt", content: "correct\n" }] };
      thinking.push([model, think]);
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
    ["verification", "unchanged", "worker-error", "worker-error"]);
  assert.deepEqual(thinking, [[small, false], [small, true], [medium, false], [medium, true], [large, false]]);
  assert.deepEqual(result.branches, [{ branch: "alpha", model: large }, { branch: "beta", model: small }]);
});

function checkFixture(t) {
  const root = mkdtempSync(join(tmpdir(), "isolated-check-"));
  t.after(() => rmSync(root, {recursive: true, force: true}));
  const directory = join(root, "checkout");
  mkdirSync(directory);
  const git = (...args) => execFileSync("git", args, {cwd: directory, stdio: "ignore"});
  git("init", "-q");
  git("config", "core.autocrlf", "false");
  for (const file of ["alpha", "beta"]) writeFileSync(join(directory, file), "original");
  git("add", ".");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "Initial");
  const ok = [process.execPath, "-e", "void 0"];
  return {
    directory, scratchHome: root, receiptHome: join(root, "receipts"), providerID: "ollama", model: small, escalation: false,
    branches: ["alpha", "beta"].map(file => ({name:file, files:[file], context:[], request:"Edit " + file})),
    plans: {alpha:ok, beta:ok}, checks: {gate:ok, behavior:ok},
    propose: async ({task}) => ({files:[{path:task.files[0], content:"fixed"}]}),
  };
}

test("a rejected branch check reports both workspace side effects and the failed command", async t => {
  const fixture = checkFixture(t);
  fixture.plans.alpha = [process.execPath, "-e",
    'require("fs").writeFileSync("audit record.txt", "temp"); throw new Error("invalid stored quantity")'];
  const events = [];
  const result = await runParallelRepair({...fixture, report: e => events.push(e)});
  assert.equal(result.status, "branch-failed");
  const failure = result.branches.find(branch => branch.branch === "alpha");
  const receipt = events.find(e => e.phase === "check-output" && e.reason.includes('"alpha"'));
  assert.match(failure.diagnostic, /modified the candidate/);
  assert.ok(failure.diagnostic.includes('Untracked paths created: ["audit record.txt"]'), failure.diagnostic);
  assert.match(failure.diagnostic, /Error: invalid stored quantity/);
  assert.ok(failure.diagnostic.includes(receipt.outputPath));
  assert.equal(readFileSync(receipt.outputPath).length, receipt.outputBytes);
  assert.equal(existsSync(join(fixture.directory, "audit record.txt")), false);
});

test("verbose isolated checks retain complete pageable stdout and stderr after worktree cleanup", async t => {
  const fixture = checkFixture(t);
  const lines = "A".repeat(79) + "\n";
  const firstPage = lines.repeat(1600);
  const lastPage = lines.replaceAll("A", "B").repeat(1600);
  const original = firstPage + "middle marker\n" + lastPage + "final marker\n";
  const writer = [
    'const fs = require("node:fs");',
    'fs.writeSync(1, ("A".repeat(79) + "\\n").repeat(1600));',
    'fs.writeSync(2, "middle marker\\n");',
    'fs.writeSync(1, ("B".repeat(79) + "\\n").repeat(1600));',
    'fs.writeSync(2, "final marker\\n");',
  ].join("\n");
  const events = [];
  fixture.plans.alpha = [process.execPath, "-e", writer];
  fixture.checks.behavior = [process.execPath, "-e", writer + "\nprocess.exitCode = 3;"];
  const result = await runParallelRepair({...fixture, report:event => events.push(event)});
  assert.equal(result.status, "integration-failed");
  assert.match(result.diagnostic, /exit 3/);
  assert.match(result.diagnostic, /final marker/);
  assert.ok(result.diagnostic.length < 3200);
  const rows = events.filter(event => event.phase === "check-output" && event.outputBytes === Buffer.byteLength(original));
  assert.deepEqual(rows.map(row=>row.passed), [true, false]);
  assert.notEqual(rows[0].outputPath, rows[1].outputPath);
  assert.ok(result.diagnostic.includes(rows[1].outputPath));
  for (const row of rows) {
    assert.ok(row.outputPath.startsWith(join(fixture.receiptHome, "tool_")));
    assert.equal(readFileSync(row.outputPath, "utf8"), original);
    const fd = openSync(row.outputPath, "r");
    try {
      const page = Buffer.alloc(14);
      assert.equal(readSync(fd, page, 0, page.length, Buffer.byteLength(firstPage)), 14);
      assert.equal(page.toString(), "middle marker\n");
    } finally { closeSync(fd); }
  }
});

test("cancelling an isolated check releases its descendant and retains output", async t => {
  const fixture = checkFixture(t);
  const ready = join(fixture.scratchHome, "ready.json");
  const listener = 'const net=require("net"),fs=require("fs");const s=net.createServer();' +
    's.listen(0,"127.0.0.1",()=>{fs.writeSync(1,"child listening\\n");fs.writeFileSync(process.argv[1],JSON.stringify(s.address().port));});';
  fixture.plans.alpha = [process.execPath,"-e",
    'require("node:child_process").spawn(process.execPath,["-e",process.argv[1],process.argv[2]],{stdio:"inherit"});',
    listener, ready];
  const abort = new AbortController();
  const events = [];
  const done = assert.rejects(runParallelRepair({...fixture,signal:abort.signal, report:event=>events.push(event)}), {name:"AbortError"});
  try {
    for (let count = 0; count < 200 && !existsSync(ready); count++) await wait(25);
    assert.ok(existsSync(ready), "owned server started");
  } finally { abort.abort(); await done; }
  const server = createServer();
  server.listen(JSON.parse(readFileSync(ready, "utf8")), "127.0.0.1");
  await once(server,"listening");
  await new Promise(resolve => server.close(resolve));
  const stopped = events.find(event => event.phase === "check-output" && event.reason.includes('"alpha"') && event.diagnostic.includes("cancelled"));
  assert.ok(stopped);
  assert.equal(readFileSync(stopped.outputPath,"utf8"),"child listening\n");
  assert.equal(readFileSync(join(fixture.directory,"alpha"),"utf8"),"original");
});

test("effective worker windows preserve the original inputs and partial output through same-tier continuation", async t => {
  const caseDir = process.env.SOVEREIGN_WORKER_WINDOW_CASE;
  let samples = [small, medium].map((model, i) => ({
    model, inputTokens: 6500 + i * 1200, outputTokens: 3400,
    original: {request: "Update the bounded queue", allowedPaths: ["queue.mjs"],
      files: [{path: "queue.mjs", text: "// queue entry\n".repeat(1600)}], previousFailure: "queue did not drain"},
  }));
  if (caseDir) {
    const wire = readFileSync(join(caseDir, "..", "private-wire", "test1.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line).generation);
    const log = readFileSync(join(caseDir, "backend.log"), "utf8");
    samples = [...log.matchAll(/phase=generation-timing branch=\S+ model=(\S+) timing=(\{[^\n}]+\})/g)].flatMap(([, model, raw]) => {
      const timing = JSON.parse(raw);
      if (timing.finish !== "length") return [];
      const matches = wire.filter(body => body?.model === model && body.think === true && body.format?.properties?.files &&
        body.messages.length === 2 && body.options.num_predict === timing.outputTokens);
      assert.equal(matches.length, 1, "each measured cutoff must identify its original wire request");
      return [{model, ...timing, original: JSON.parse(matches[0].messages[1].content)}];
    });
    assert.deepEqual(samples.map(row => row.model), [small, medium]);
  }
  const directory = mkdtempSync(join(tmpdir(), "parallel-wire-"));
  t.after(() => rmSync(directory, {recursive: true, force: true}));
  for (const {model, inputTokens, outputTokens, original} of samples) {
    const drafts = {thinking: "reason ".repeat(Math.ceil(outputTokens * 4 / 7)), content: '{"files":['};
    const proposal = {files: [{path: original.allowedPaths[0], content: "complete candidate"}]};
    const requests = [], receipts = [], bodies = [];
    const url = await serveOllama(t, async (request, response) => {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      requests.push(JSON.parse(Buffer.concat(chunks)));
      const event = requests.length === 1
        ? {done: true, done_reason: "length", message: drafts, prompt_eval_count: inputTokens, eval_count: outputTokens}
        : {done: true, done_reason: "stop", message: {content: JSON.stringify(proposal)}};
      bodies.push(Buffer.from(JSON.stringify(event) + "\n"));
      response.end(bodies.at(-1));
    });
    const value = await ollamaProposal({url, model, think: true, thinkingPolicy: {}, contextWindow: 32768,
      receiptHome: directory, onReceipt: receipt => receipts.push(receipt),
      task: {request: original.request, files: original.allowedPaths},
      files: Object.fromEntries(original.files.map(row => [row.path, row.text])),
      diagnostic: original.previousFailure, recovery: original.recovery});
    assert.deepEqual(value, proposal);
    assert.deepEqual(requests.map(body => [body.model, body.think, body.options.num_ctx, body.options.num_predict]),
      [[model, true, 32768, 4096], [model, true, 32768, 4096]]);
    const expectedFiles = original.files.map(file => ({
      ...file,
      role: original.allowedPaths.includes(file.path) ? "editable source" : "read-only reference",
    }));
    assert.deepEqual(JSON.parse(requests[0].messages[1].content), {...original, files: expectedFiles});
    assert.deepEqual(requests[1].messages.slice(0, 2), requests[0].messages);
    assert.deepEqual(requests[1].messages[2], {role: "assistant", ...drafts});
    assert.deepEqual(receipts.map(row => [row.finish, row.transportComplete, row.streamComplete, row.jsonComplete]),
      [["length", true, true, false], ["stop", true, true, true]]);
    for (const [i, receipt] of receipts.entries()) {
      assert.equal(receipt.outputBytes, bodies[i].length);
      assert.deepEqual(readFileSync(receipt.outputPath), bodies[i]);
      if (process.platform !== "win32") assert.equal(statSync(receipt.outputPath).mode & 0o777, 0o600);
    }
  }
});

test("an unparseable or oversized stream retains all received bytes without accepting a proposal", async t => {
  const directory = mkdtempSync(join(tmpdir(), "parallel-rejected-"));
  t.after(() => rmSync(directory, {recursive: true, force: true}));
  for (const [body, pattern] of [
    ["broken\n" + "suffix\n".repeat(34), /JSON|Unexpected/],
    ["x".repeat(1024 * 1024 + 375) + "\nlast bytes\n", /response limit/],
    ['{"message":{"content":"partial"},"done":false}\n', /disconnected/],
  ]) {
    const url = await serveOllama(t, async (request, response) => {
      request.resume();
      response.write(body.slice(0, 16));
      response.end(body.slice(16));
    });
    const receipts = [];
    await assert.rejects(ollamaProposal({url, model: small, task: {request: "update", files: ["a"]}, files: {a: "old"},
      receiptHome: directory, onReceipt: receipt => receipts.push(receipt)}), pattern);
    assert.equal(receipts.length, 1);
    assert.equal(receipts[0].jsonComplete, false);
    assert.equal(receipts[0].streamComplete, false);
    assert.equal(receipts[0].outputBytes, Buffer.byteLength(body));
    assert.equal(readFileSync(receipts[0].outputPath, "utf8"), body);
  }
});

test("failed-test inactivity never starts on silence, ordinary output, TODO, shell chains, or a non-test command", () => {
  for (const cmd of [["node", "build.js"], "node --test a.js && build"]) assert.equal(failedTestWatchdog(cmd, "10"), undefined);
  const guard = failedTestWatchdog(["node", "--test"], "10");
  const poll = (size, output, time) => guard.inspect(size, () => output, time);
  assert.equal(poll(0, "", 0), undefined);
  assert.equal(poll(0, "", 1000), undefined);
  assert.equal(poll(20, "console mentions failure", 1001), undefined);
  assert.equal(poll(21, "not ok 1 - planned # TODO", 1002), undefined);
  assert.equal(poll(21, "", 2000), undefined);
  assert.equal(poll(52, "not ok 2 - unexpected", 2001), undefined);
  assert.equal(poll(60, "more output", 2010), undefined);
  assert.equal(poll(60, "", 2019), undefined);
  assert.match(poll(60, "", 2020), /stopped before the command exited/);
});

test("a stalled failed test preserves the full receipt, stops its owned listener, and returns the sibling result", {timeout: 15000}, async t => {
  const fixture = checkFixture(t);
  const probe = join(fixture.scratchHome, "probe.test.cjs");
  const ports = join(fixture.scratchHome, "ports");
  const body = "full verifier receipt " + "r".repeat(6000);
  writeFileSync(probe, [
    'const {test}=require("node:test"); const fs=require("node:fs");',
    'test("transport rejects invalid input",async()=>{',
    'const server=require("node:net").createServer(); await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));',
    'fs.appendFileSync('+JSON.stringify(ports)+',server.address().port+"\\n");',
    'console.log('+JSON.stringify(body)+');throw Error("invalid result");});',
  ].join("\n"));
  const old = process.env.SOVEREIGN_FAILED_TEST_IDLE_MS;
  process.env.SOVEREIGN_FAILED_TEST_IDLE_MS = "200";
  t.after(() => { if (old === undefined) delete process.env.SOVEREIGN_FAILED_TEST_IDLE_MS; else process.env.SOVEREIGN_FAILED_TEST_IDLE_MS=old; });
  const nested = process.env.NODE_TEST_CONTEXT;
  delete process.env.NODE_TEST_CONTEXT;
  t.after(() => { if (nested !== undefined) process.env.NODE_TEST_CONTEXT = nested; });
  fixture.plans.alpha = [process.execPath,"--test",probe];
  const healthy = join(fixture.scratchHome,"healthy.test.cjs");
  writeFileSync(healthy, 'require("node:test")("quiet work stays healthy",async()=>{console.log("ordinary output: RangeError: Maximum call stack size exceeded");await new Promise(resolve=>setTimeout(resolve,750))})');
  fixture.plans.beta = [process.execPath,"--test",healthy];
  const events = [];
  const result = await runParallelRepair({...fixture, report: event => events.push(event)});
  assert.equal(result.status,"branch-failed");
  const stalled = events.filter(event => event.phase === "check-output" && event.stalled);
  assert.ok(stalled.length);
  assert.ok(events.some(row => row.phase === "check-output" && row.reason.includes('"beta"') && row.passed && row.elapsedMs >= 700));
  for (const receipt of stalled) {
    const text = readFileSync(receipt.outputPath,"utf8");
    assert.equal(receipt.outputBytes,Buffer.byteLength(text));
    assert.ok(text.includes(body));
    assert.match(receipt.diagnostic,/failed test.*no further output/);
    assert.equal(receipt.passed,false);
  }
  for (const port of readFileSync(ports,"utf8").trim().split("\n").map(Number)) {
    const server = createServer(); server.listen(port,"127.0.0.1");
    await once(server,"listening"); await new Promise(resolve=>server.close(resolve));
  }
  assert.equal(readFileSync(join(fixture.directory,"alpha"),"utf8"),"original");
});

test("an unresponsive failed reporter gets a chance to flush before its process group is killed", {skip: process.platform === "win32", timeout: 15000}, async t => {
  const fixture = checkFixture(t);
  const runner = join(fixture.scratchHome, "node");
  const ports = join(fixture.scratchHome, "port");
  writeFileSync(runner, [
    "#!/usr/bin/env node",
    'const server = require("node:net").createServer();',
    'process.on("SIGTERM", () => process.stdout.write("reporter received termination\\n"));',
    'server.listen(0, "127.0.0.1", () => {',
    '  require("node:fs").writeFileSync(' + JSON.stringify(ports) + ', String(server.address().port));',
    '  console.log("✖ rejected configuration (2ms)");',
    '});',
  ].join("\n"), {mode: 0o700});
  const idle = process.env.SOVEREIGN_FAILED_TEST_IDLE_MS;
  process.env.SOVEREIGN_FAILED_TEST_IDLE_MS = "130";
  t.after(() => { if (idle === undefined) delete process.env.SOVEREIGN_FAILED_TEST_IDLE_MS; else process.env.SOVEREIGN_FAILED_TEST_IDLE_MS = idle; });
  fixture.plans.alpha = [runner, "--test"];
  const events = [];
  const propose = async args => {
    if (args.task.name === "alpha" && args.recovery) throw Error("No second proposal");
    return fixture.propose(args);
  };
  const result = await runParallelRepair({...fixture, propose, report: e => events.push(e)});
  const stopped = events.find(e => e.phase === "check-output" && e.stalled);
  assert.equal(result.status, "branch-failed");
  assert.equal(stopped.passed, false);
  assert.match(readFileSync(stopped.outputPath, "utf8"), /reporter received termination/);
  const listener = createServer().listen(Number(readFileSync(ports, "utf8")), "127.0.0.1");
  await once(listener, "listening");
  await new Promise(resolve => listener.close(resolve));
});

test("a stalled check hands off its own receipt and the earlier completed failure on the earlier worker tree", {timeout: 15000}, async t => {
  const fixture = checkFixture(t);
  const contextFile = "contract.test.cjs";
  const caller = 'test("service remains callable", () => require("./alpha")());';
  writeFileSync(join(fixture.directory, contextFile), 'const {test} = require("node:test");\n' + caller + '\n');
  execFileSync("git", ["add", contextFile], {cwd: fixture.directory});
  execFileSync("git", ["-c","user.name=Fixture","-c","user.email=fixture@example.invalid","commit","-qm","Public contract"], {cwd: fixture.directory});
  fixture.branches[0].context = [contextFile];
  fixture.plans.alpha = [process.execPath, "--test", contextFile];
  const nested = process.env.NODE_TEST_CONTEXT, idle = process.env.SOVEREIGN_FAILED_TEST_IDLE_MS;
  delete process.env.NODE_TEST_CONTEXT;
  process.env.SOVEREIGN_FAILED_TEST_IDLE_MS = "175";
  t.after(() => {
    if (nested !== undefined) process.env.NODE_TEST_CONTEXT = nested;
    if (idle === undefined) delete process.env.SOVEREIGN_FAILED_TEST_IDLE_MS; else process.env.SOVEREIGN_FAILED_TEST_IDLE_MS = idle;
  });
  const originalCause = '  throw new TypeError("worker adapter returned a scalar");';
  const recovery = [];
  fixture.propose = async ({task, recovery: input}) => {
    if (task.name === "beta") return {files:[{path:"beta",content:"fixed"}]};
    recovery.push(input);
    const script = input ? '  setInterval(() => {}, 1000);\n  throw Error("new candidate failed");' : originalCause;
    return {files:[{path:"alpha",content:"module.exports = () => {\n" + script + "\n};\n"}]};
  };
  const result = await runParallelRepair(fixture);
  assert.equal(result.status, "branch-failed");
  const {latestCheck, previousCompletedCheck: prior} = result.branches.find(row => row.branch === "alpha");
  assert.equal(latestCheck.stalled, true);
  if (process.platform !== "win32") {
    assert.ok(latestCheck.causes.some(line => line.includes("new candidate failed")), latestCheck.causes);
    assert.ok(latestCheck.sites.some(site => site.role === "context" && site.text === caller));
    assert.match(readFileSync(latestCheck.outputPath, "utf8"), /new candidate failed/);
  }
  assert.equal(prior.stalled, false);
  assert.notEqual(prior.snapshot, latestCheck.snapshot);
  assert.deepEqual(recovery[1].latestCheck, prior);
  assert.ok(prior.causes.some(line => line.includes("worker adapter returned a scalar")));
  assert.ok(prior.sites.some(site => site.role === "implementation" && site.text === originalCause));
  assert.ok(prior.sites.some(site => site.role === "context" && site.text === caller));
  for (const check of [prior, latestCheck]) assert.equal(readFileSync(check.outputPath).length, check.outputBytes);
  assert.equal(result.branches.find(row => row.branch === "beta").previousCompletedCheck, undefined);
  assert.equal(readFileSync(join(fixture.directory,"alpha"), "utf8"), "original");
});

test("a public caller and implementation retain the setup and assignment around cited lines", () => {
  const root = join(tmpdir(), "converter-proof");
  const files = {"codec.js": "const codec = open();\ncodec.emit = value => {\n  return deferred(() => {\n    const fn = codec.emit.bind(codec);\n    return fn(value);\n  });\n};",
    "sample.js": "const item = make({destination: temporary});\nconst result = item.emit(5).end();\nassert.equal(result, 3);"};
  const diagnostic = ["TypeError: end is not a function", "    at " + join(root, "codec.js") + ":3:12",
    "    at " + join(root, "sample.js") + ":2:29"].join("\n");
  const check = workerCheckEvidence(root, files, ["codec.js"], {diagnostic, verified: [
    {name: "contract", passed: false, outputPath: "receipt", outputBytes: 90}]}, "candidate-A");
  assert.equal(check.snapshot, "candidate-A");
  const implementation = check.sites.find(site => site.role === "implementation");
  const caller = check.sites.find(site => site.role === "context");
  assert.deepEqual(implementation.nearby.map(row => row.line), [1, 2, 4, 5]);
  assert.equal(implementation.nearby.find(row => row.line === 2).text, "codec.emit = value => {");
  assert.equal(implementation.nearby.find(row => row.line === 4).text, "    const fn = codec.emit.bind(codec);");
  assert.deepEqual(caller.nearby.map(row => row.text), [files["sample.js"].split("\n")[0], "assert.equal(result, 3);"]);
});

test("failure citations stay within declared files and the exact tested worktree", () => {
  const root = join(tmpdir(),"contract-proof");
  const caller = "consumer.run().next()";
  const files = {"owned.js":"wrapper();","contract.js":caller};
  const diagnostic = "TypeError: wrong return\n  at " + join(tmpdir(),"unrelated","owned.js") + ":1:1\n  at " + join(root,"contract.js") + ":1:10\n";
  const verified = [{name:"unit",passed:false,outputPath:"receipt",outputBytes:100}];
  const evidence = workerCheckEvidence(root, files, ["owned.js"], {verified, diagnostic}, "tested");
  assert.deepEqual(evidence.sites,[{role:"context",file:"contract.js",line:1,text:caller}]);
  assert.equal(workerCheckEvidence(root,files,["owned.js"],{verified:[],diagnostic},"tested"),undefined);
});

test("pre-verdict inactivity needs a complete terminal V8 overflow from this working directory", () => {
  const root = join(tmpdir(), "runtime-guard");
  const location = join(root, "service.mjs") + ":9";
  const evidence = ["Exception in PromiseRejectCallback:", location, "  schedule(next);", "  ^", "", "RangeError: Maximum call stack size exceeded"].join("\n");
  const inspect = text => {
    const guard = failedTestWatchdog(["node","--test"], "10", root);
    guard.inspect(Buffer.byteLength(text), () => text, 0);
    return guard.inspect(Buffer.byteLength(text), () => text, 100);
  };
  assert.match(inspect(evidence), /before the test verdict/);
  for (const text of [
    "RangeError: Maximum call stack size exceeded",
    evidence.replace("Exception in PromiseRejectCallback:", "Caught RangeError:"),
    evidence.replace(location, join(tmpdir(),"unrelated","service.mjs") + ":9"),
    evidence.replace("  ^", ""),
    evidence.replace("RangeError: Maximum call stack size exceeded", "TypeError: different condition"),
    evidence + "\nbackground cleanup is making progress",
    evidence.split("\n").map(line => "# " + line).join("\n"),
  ]) assert.equal(inspect(text), undefined);
  const guard = failedTestWatchdog(["node","--test"], "10", root);
  guard.inspect(evidence.length, () => evidence, 0);
  guard.inspect(evidence.length + 2, () => evidence + "\n✔ operation succeeded (2ms)", 6);
  assert.equal(guard.inspect(evidence.length + 2, () => "", 50), undefined);
});

test("the saved incomplete runtime receipt arms the guard without a failed-test reporter line", {skip: !process.env.SOVEREIGN_RUNTIME_RECEIPT}, () => {
  const bytes = readFileSync(process.env.SOVEREIGN_RUNTIME_RECEIPT);
  const guard = failedTestWatchdog(["node","--test"], "60000", process.env.SOVEREIGN_RUNTIME_WORKSPACE);
  assert.equal(guard.inspect(bytes.length, () => bytes.toString(), 1), undefined);
  assert.equal(guard.inspect(bytes.length, () => "", 60000), undefined);
  assert.match(guard.inspect(bytes.length, () => "", 60001), /before the test verdict/);
});

test("a scoped exact repair avoids retransmitting a complete checked file and preserves its full evidence", async t => {
  const fixture = checkFixture(t);
  const large = "unchanged record\n".repeat(920) + "mode=retry\nvalue=1\n";
  fixture.plans.alpha = [process.execPath, "-e", 'if(!require("fs").readFileSync("alpha","utf8").includes("value=2")) throw Error("wrong quantity")'];
  const events = [], requests = [];
  const url = await serveOllama(t, async (request,response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks)), payload = JSON.parse(body.messages[1].content);
    const [path] = payload.allowedPaths;
    requests.push({body,payload});
    const files = path === "beta" ? [{path,content:"ready"}] : payload.recovery ?
      [{path,edits:[{oldString:"mode=retry",newString:"mode=done"},{oldString:"value=1",newString:"value=2"}]}] : [{path,content:large}];
    response.end(JSON.stringify({done:true, done_reason:"stop", message:{content:JSON.stringify({files})}}));
  });
  const result = await runParallelRepair({...fixture, propose:ollamaProposal, url, report:event => events.push(event)});
  assert.equal(result.status,"passed");
  const calls = requests.filter(({payload}) => payload.allowedPaths[0] === "alpha");
  assert.equal(calls.length,2);
  const [initial,retry] = calls;
  assert.deepEqual(initial.body.format.properties.files.items.properties.path.enum,["alpha"]);
  assert.deepEqual(retry.body.format.properties.files.items.anyOf.map(schema => schema.properties.path.enum),[["alpha"],["alpha"]]);
  assert.equal(retry.payload.files.find(file=>file.path==="alpha").text,large);
  assert.equal(retry.payload.recovery.latestCheck.snapshot,retry.payload.recovery.currentCandidate);
  assert.ok(retry.payload.recovery.latestCheck.causes.some(cause=>cause.includes("wrong quantity")));
  assert.match(readFileSync(retry.payload.recovery.latestCheck.outputPath,"utf8"),/wrong quantity/);
  assert.match(retry.payload.previousFailure, /wrong quantity/);
  assert.doesNotMatch(retry.payload.recovery.nextAction + retry.payload.recovery.attempts[0].diagnostic, /wrong quantity/);
  assert.equal(readFileSync(join(fixture.directory,"alpha"),"utf8"),large.replace("mode=retry","mode=done").replace("value=1","value=2"));
  const receipts = events.filter(e=>e.phase==="proposal-output" && e.branch==="alpha");
  assert.ok(receipts[1].outputBytes < receipts[0].outputBytes / 10);
  assert.equal(events.filter(e=>e.phase==="applied").length,1);
});

test("a later ambiguous worker edit rejects the whole proposal before integration", async t => {
  const fixture = checkFixture(t);
  fixture.plans.alpha = [process.execPath,"-e",'throw Error("still pending")'];
  const result = await runParallelRepair({...fixture, propose: async ({task,recovery}) => {
    const [path] = task.files;
    if (path === "beta") return {files:[{path,content:"complete"}]};
    return recovery ? {files:[{path,edits:[{oldString:"caps",newString:"set"},{oldString:"repeat",newString:"remove"}]}]}
      : {files:[{path,content:"caps\nrepeat\nrepeat"}]};
  }});
  assert.equal(result.status,"branch-failed");
  assert.match(result.branches.find(row=>row.branch==="alpha").diagnostic,/matches multiple locations/);
  assert.equal(readFileSync(join(fixture.directory,"alpha"),"utf8"),"original");
});

test("a changed worker snapshot invalidates exact edits before they can replace newer content", async t => {
  const fixture = checkFixture(t);
  fixture.plans.alpha = [process.execPath,"-e",'throw Error("repair needed")'];
  const result = await runParallelRepair({...fixture, propose:async ({task,recovery}) => {
    const [path] = task.files;
    if (path !== "alpha" || !recovery) return {files:[{path,content:"ready"}]};
    const trees = execFileSync("git", ["worktree","list","--porcelain"], {cwd:fixture.directory,encoding:"utf8"});
    const target = trees.split("\n").find(line => line.startsWith("worktree ") && line.endsWith("/branch-0"));
    assert.ok(target);
    writeFileSync(join(target.slice("worktree ".length),path),"intervening edit");
    return {files:[{path,edits:[{oldString:"ready",newString:"changed"}]}]};
  }});
  assert.equal(result.status,"branch-failed");
  assert.match(result.branches.find(row=>row.branch==="alpha").diagnostic,/candidate changed/);
  assert.equal(readFileSync(join(fixture.directory,"alpha"),"utf8"),"original");
});

test("an exact-edit proposal spans multiple recorded fragments before its file path is emitted", async t => {
  const options = {model:small,think:false, contextWindow:32768, task:{request:"Update count",files:["counter"]},
    files:{counter:"count=0"}, recovery:{ currentCandidate:"tree",latestCheck:{snapshot:"tree"}}};
  const pieces = ['{"files":[{"edits":[{"oldString":"cou','nt=0","newString":"count','=', '1"}],"path":"counter"}]}'];
  let calls = 0;
  const url = await serveOllama(t, async (req,res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks));
    if (calls) assert.equal(body.format,undefined);
    const previous = pieces.slice(0,calls).join("");
    const content = previous.slice(-128) + pieces[calls++];
    res.end(JSON.stringify({done:true,done_reason:calls===pieces.length?"stop":"length",message:{content}}));
  });
  const proposal = await ollamaProposal({...options,url});
  assert.deepEqual(proposal,{files:[{path:"counter",edits:[{oldString:"count=0",newString:"count=1"}]}]});
  assert.equal(calls,pieces.length);
});
