import assert from "node:assert/strict";
import { setImmediate as nextTurn } from "node:timers/promises";
import { createLookup } from "./src/main.js";

function observe(result) {
  result.catch(() => {});
  return result;
}

const cases = [
  ["normalize keys and skip blank input", async () => {
    const keys = [];
    const service = createLookup([async key => { keys.push(key); return key; }]);
    assert.deepEqual(await service.lookup("  "), []);
    assert.deepEqual(await service.lookup(" MiXeD "), ["mixed"]);
    assert.deepEqual(keys, ["mixed"]);
  }],
  ["tolerate one failed source and retain source order", async () => {
    const service = createLookup([
      async () => "first",
      async () => { throw new Error("provider unavailable"); },
      async () => "second",
      async () => "first",
      async () => null,
    ]);
    assert.deepEqual(await service.lookup("test"), ["first", "second"]);
  }],
  ["share pending requests and expire completed results", async () => {
    let time = 4;
    const pending = [];
    const service = createLookup([() => new Promise(resolve => pending.push(resolve))], {
      ttlMs: 10,
      now: () => time,
    });
    const one = observe(service.lookup("join"));
    const two = observe(service.lookup(" JOIN "));
    await nextTurn();
    assert.equal(pending.length, 1);
    time = 20;
    pending[0]("cached");
    assert.deepEqual(await Promise.all([one, two]), [["cached"], ["cached"]]);
    time = 29;
    assert.deepEqual(await service.lookup("join"), ["cached"]);
    time = 30;
    const refresh = observe(service.lookup("join"));
    await nextTurn();
    assert.equal(pending.length, 2);
    pending[1]("refreshed");
    assert.deepEqual(await refresh, ["refreshed"]);
  }],
  ["invalidate a pending request without reusing its result", async () => {
    const pending = [];
    const service = createLookup([() => new Promise(resolve => pending.push(resolve))]);
    const old = observe(service.lookup("record"));
    await nextTurn();
    service.invalidate(" RECORD ");
    const fresh = observe(service.lookup("record"));
    await nextTurn();
    assert.equal(pending.length, 2);
    pending[0]("obsolete");
    assert.deepEqual(await old, ["obsolete"]);
    const follower = observe(service.lookup("record"));
    await nextTurn();
    assert.equal(pending.length, 2);
    pending[1]("current");
    assert.deepEqual(await Promise.all([fresh, follower]), [["current"], ["current"]]);
    assert.deepEqual(await service.lookup("record"), ["current"]);
  }],
  ["allow a retry after all sources fail", async () => {
    let calls = 0;
    const service = createLookup([async () => {
      if (++calls === 1) throw new Error("offline");
      return "recovered";
    }]);
    await assert.rejects(service.lookup("restore"));
    assert.deepEqual(await service.lookup("restore"), ["recovered"]);
  }],
];

for (const [name, check] of cases) {
  let timer;
  try {
    await Promise.race([
      check(),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("lookup did not settle")), 1000);
      }),
    ]);
    console.log("PASS " + name);
  } catch (error) {
    const messages = String(error?.message ?? error).split("\n").map(line => line.trim()).filter(Boolean);
    console.error("FAIL " + name + " — " + messages.slice(0, 8).join(" ").slice(0, 230));
    process.exitCode = 1;
  } finally {
    clearTimeout(timer);
  }
}
