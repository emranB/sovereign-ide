import assert from "node:assert/strict";
import { createLookup } from "./src/main.js";

const tick = () => new Promise(resolve => setImmediate(resolve));
const cases = {
  sources: async () => {
    const inputs = [];
    const service = createLookup([
      key => { inputs.push(key); return "red"; },
      async () => { throw new Error("offline"); },
      () => "blue",
      () => "red",
      () => null,
    ]);
    assert.deepEqual(await service.lookup("   "), []);
    assert.deepEqual(await service.lookup(" Widget "), ["red", "blue"]);
    assert.deepEqual(inputs, ["widget"]);
  },
  retries: async () => {
    let available = false;
    const service = createLookup([
      async () => { if (!available) throw new Error("offline"); return "available"; },
    ]);
    await assert.rejects(service.lookup("widget"));
    available = true;
    assert.deepEqual(await service.lookup("widget"), ["available"]);
  },
  coalescing: async () => {
    let calls = 0;
    let time = 1000;
    const service = createLookup([key => { calls++; return key; }], { ttlMs: 4, now: () => time });
    assert.deepEqual(await Promise.all([service.lookup("Widget"), service.lookup(" widget ")]), [["widget"], ["widget"]]);
    time += 3;
    await service.lookup("widget");
    assert.equal(calls, 1);
    time++;
    await service.lookup("widget");
    assert.equal(calls, 2);
  },
  invalidation: async () => {
    const release = [];
    const service = createLookup([() => new Promise(resolve => release.push(resolve))]);
    const old = service.lookup("Widget");
    await tick();
    service.invalidate(" Widget ");
    const fresh = service.lookup("widget");
    await tick();
    assert.equal(release.length, 2, "Invalidation must allow a new request while the old request is still pending");
    release[0]("old");
    assert.deepEqual(await old, ["old"]);
    const follower = service.lookup(" WIDGET ");
    await tick();
    assert.equal(release.length, 2, "Finishing the old request must preserve the newer pending request");
    release[1]("fresh");
    assert.deepEqual(await Promise.all([fresh, follower]), [["fresh"], ["fresh"]]);
  },
};
const selected = process.argv[2];
for (const [name, check] of Object.entries(cases)) {
  if (selected && selected !== name) continue;
  let timer;
  try {
    await Promise.race([
      check(),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("Public check stalled")), 1500); }),
    ]);
    console.log("PASS " + name);
  } catch (error) {
    console.error("FAIL " + name + "\n" + error.message);
    process.exitCode = 1;
  } finally {
    clearTimeout(timer);
  }
}
