const primary = (source) => ({ "src/main.js": source });
const assert = 'import assert from "node:assert/strict";\n';

export const tasks = [
  {
    title: "1. Single condition",
    prompt: "Fix shipping so an order totaling exactly 5000 cents qualifies for free shipping. Preserve all other behavior.",
    files: primary('export const shipping = total => total > 5000 ? 0 : 499;\n'),
    check: assert + `
import { shipping } from "./src/main.js";
for (const [input, expected] of [[0,499],[4999,499],[5000,0],[5001,0]]) assert.equal(shipping(input), expected);
`,
  },
  {
    title: "2. Two-file feature",
    prompt: "Support the 'paused' status. The parser should accept it, and a paused record should emit 'job.paused'. Keep unknown handling and all existing events.",
    files: {
      "src/main.js": 'import { parseStatus } from "./status.js";\nconst events = { active: "job.active", canceled: "job.canceled" };\nexport const event = status => events[parseStatus(status)] ?? "job.unknown";\n',
      "src/status.js": 'export const parseStatus = value => ["active", "canceled"].includes(value) ? value : "unknown";\n',
    },
    check: assert + `
import { event } from "./src/main.js";
import { parseStatus } from "./src/status.js";
assert.equal(parseStatus("paused"),"paused");
for (const [input, expected] of [["paused","job.paused"],["active","job.active"],["canceled","job.canceled"],["bad","job.unknown"]]) assert.equal(event(input),expected);
`,
  },
  {
    title: "3. Configuration and cross-file contract",
    prompt: "Read the project README, then implement its new shipping policy. Preserve the quote shape and exports. Update the configuration, shipping rule, and quote wiring.",
    files: {
      "README.md": "Export quote(subtotal, env) from src/main.js. FREE_SHIPPING_AT is a non-negative, base-10 safe integer string (decimal digits only, no whitespace); default 5000. The threshold is inclusive. MODE exactly express always costs 1299 cents; standard below the threshold costs 499. The result is { subtotal, shipping, total }. Run npm run build and npm test.",
      "src/main.js": 'import { shippingFor } from "./shipping.js";\nexport function quote(subtotal) { const shipping = shippingFor(subtotal); return { subtotal, shipping, total: subtotal + shipping }; }\n',
      "src/config.js": 'export const settings = env => ({ threshold: 5000, mode: "standard" });\n',
      "src/shipping.js": 'export const shippingFor = subtotal => subtotal > 5000 ? 0 : 499;\n',
    },
    check: assert + `
import { quote } from "./src/main.js";
import { settings } from "./src/config.js";
import { shippingFor } from "./src/shipping.js";
assert.deepEqual(quote(0,{FREE_SHIPPING_AT:"0"}),{subtotal:0,shipping:0,total:0});
assert.equal(quote(6000,{MODE:"express"}).shipping,1299);
assert.equal(quote(2999,{FREE_SHIPPING_AT:"3000"}).shipping,499);
assert.equal(shippingFor(3000,settings({FREE_SHIPPING_AT:"3000"})),0);
assert.equal(settings({MODE:"EXPRESS"}).mode,"standard");
for(const value of ["","-1","+1","1e3","1.5"," 42","9007199254740992"]) assert.equal(settings({FREE_SHIPPING_AT:value}).threshold,5000);
`,
  },
  {
    title: "4. Async job runner",
    prompt: "Implement the job runner contract in the README. Keep the public API and make the changes in source files. Run the project checks.",
    files: {
      "README.md": "createRunner(run, { retries = 1 } = {}) takes an async function and returns an async submit(id, value). Concurrent submissions for the same id share one in-flight execution and get the first submission's value. Different ids can run at the same time. Retry a failed job up to retries extra times. Clean up in-flight state after success or final failure, so later submissions can run with a new value. Never cache completed results. Use the existing state and retry modules.",
      "src/main.js": 'import { withRetries } from "./retry.js";\nimport { makePending } from "./state.js";\nexport function createRunner(run, options = {}) { return async (id, input) => run(input); }\n',
      "src/retry.js": 'export const withRetries = async (run, retries) => run();\n',
      "src/state.js": 'export const makePending = () => new Map();\n',
    },
    check: assert + `
import { createRunner } from "./src/main.js";
import { withRetries } from "./src/retry.js";
let attempts=0;
assert.equal(await withRetries(async()=>{ if(++attempts === 1) throw Error("retry"); return 42; },1),42);
let calls=[];
let release;
const gate=new Promise(r=>{release=r});
const submit=createRunner(async value=>{calls.push(value); await gate; if(value<0) throw Error("bad"); return value;},{retries:1});
const a=submit("a",1), duplicate=submit("a",2), b=submit("b",3);
await new Promise(r=>setImmediate(r));
assert.deepEqual(calls,[1,3]); release();
assert.deepEqual(await Promise.all([a,duplicate,b]),[1,1,3]);
assert.equal(await submit("a",4),4);
await assert.rejects(submit("c",-1),/bad/);
assert.equal(calls.filter(x=>x===-1).length,2);
assert.equal(await submit("c",5),5);
`,
  },
  {
    title: "5. Multi-source cache and invalidation",
    prompt: "Implement the lookup service contract in the README. Use the existing module boundaries. Preserve exports and run the project checks.",
    files: {
      "README.md": "createLookup(sources, { ttlMs = 1000, now = Date.now } = {}) returns { lookup, invalidate }. Each source is async (normalizedKey) => value. Normalize keys by trimming and lowercasing. Empty keys return [] without contacting sources. Run sources concurrently, return unique non-null values in source order, and tolerate individual failures. If every source rejects, reject and allow immediate retry. Cache successful results per key until elapsed time reaches ttlMs, measured from completion. Coalesce in-flight requests sharing the normalized key. invalidate(key) removes cached and pending entries, so subsequent lookups start fresh; an invalidated flight can finish for its callers but must never populate the cache or remove the newer flight. Use config, sources, and cache modules.",
      "src/main.js": 'import { normalize } from "./config.js";\nimport { query } from "./sources.js";\nimport { storage } from "./cache.js";\nexport function createLookup(sources, options = {}) { return { lookup: key => query(sources, key), invalidate() {} }; }\n',
      "src/config.js": 'export const normalize = key => key;\n',
      "src/sources.js": 'export const query = (sources, key) => Promise.all(sources.map(source => source(key)));\n',
      "src/cache.js": 'export const storage = () => ({ values: new Map(), pending: new Map() });\n',
    },
    check: assert + `
import { createLookup } from "./src/main.js";
let now=10, calls=0;
const s=createLookup([async key=>{calls++;return key},async()=>{throw Error("partial")},async key=>key,async()=>null],{ttlMs:20,now:()=>now});
assert.deepEqual(await s.lookup(" "),[]);
assert.deepEqual(await Promise.all([s.lookup(" ALPHA "),s.lookup("alpha")]),[["alpha"],["alpha"]]);
assert.equal(calls,1);
now=29; assert.deepEqual(await s.lookup("alpha"),["alpha"]); assert.equal(calls,1);
now=30; await s.lookup("alpha"); assert.equal(calls,2);
let resolves=[];
const pending=createLookup([()=>new Promise(r=>resolves.push(r))]);
const old=pending.lookup(" Key "); await new Promise(r=>setImmediate(r));
pending.invalidate(" KEY ");
const latest=pending.lookup("key"); await new Promise(r=>setImmediate(r));
assert.equal(resolves.length,2);
resolves[0]("old"); assert.deepEqual(await old,["old"]);
const shared=pending.lookup("KEY"); await new Promise(r=>setImmediate(r));
assert.equal(resolves.length,2);
resolves[1]("new"); assert.deepEqual(await latest,["new"]); assert.deepEqual(await shared,["new"]);
assert.deepEqual(await pending.lookup("key"),["new"]);
let fail=true;
const recover=createLookup([async()=>{if(fail)throw Error("unavailable");return "ok"}]);
await assert.rejects(recover.lookup("x")); fail=false; assert.deepEqual(await recover.lookup("x"),["ok"]);
`,
  },
];
