import assert from "node:assert/strict";
import { createRunner } from "./src/main.js";
import { withRetries } from "./src/retry.js";

let helperAttempts = 0;
const result = await withRetries(async () => {
  if (++helperAttempts === 1) throw new Error("temporary helper failure");
  return "retried";
}, 1);
assert.equal(result, "retried", "The exported retry helper still executes and returns the task result");
assert.equal(helperAttempts, 2);

let release;
const gate = new Promise(resolve => { release = resolve; });
const calls = [];
const submit = createRunner(async value => {
  calls.push(value);
  await gate;
  if (value === "retry" && calls.filter(call => call === value).length === 1) {
    throw new Error("temporary error");
  }
  return value;
}, { retries: 1 });

const first = submit("shared", "first");
const follower = submit("shared", "ignored");
const independent = submit("independent", "another");
try {
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls.sort(), ["another", "first"]);
} finally {
  release();
}
assert.deepEqual(await Promise.all([first, follower, independent]), ["first", "first", "another"]);
assert.equal(await submit("shared", "later"), "later");
assert.equal(await submit("retry", "retry"), "retry");
assert.equal(calls.filter(value => value === "retry").length, 2);
