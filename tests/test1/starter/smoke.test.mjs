import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "./server.mjs";

test("a new board starts empty", async () => {
  const directory = await mkdtemp(join(tmpdir(), "board-"));
  const server = createServer({file: join(directory, "tasks.json")});
  await new Promise((resolve, reject) => server.listen(0, "127.0.0.1", resolve).once("error", reject));
  try {
    const response = await fetch("http://127.0.0.1:" + server.address().port + "/api/tasks");
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), []);
  } finally {
    await new Promise(resolve => server.close(resolve));
    await rm(directory, {recursive: true, force: true});
  }
});
