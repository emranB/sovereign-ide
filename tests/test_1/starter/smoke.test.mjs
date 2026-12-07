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

test("validated writes preserve every successful update and survive a restart", async () => {
  const directory = await mkdtemp(join(tmpdir(), "board-persistence-"));
  const file = join(directory, "tasks.json");
  let server;
  async function start() {
    server = createServer({file});
    await new Promise((resolve, reject) => server.listen(0, "127.0.0.1", resolve).once("error", reject));
  }
  async function request(path, status, method = "GET", body) {
    const response = await fetch("http://127.0.0.1:" + server.address().port + path, {
      method, body, headers: {"content-type": "application/json"}, signal: AbortSignal.timeout(6000),
    });
    assert.equal(response.status, status);
    if (status < 400) return response.json();
    await response.body?.cancel();
  }
  const stop = () => new Promise(resolve => server.close(resolve));
  try {
    await start();
    const tasks = await Promise.all(["Day", "Night", "Relief"].map(title =>
      request("/api/tasks", 201, "POST", JSON.stringify({title: " " + title + " "}))
    ));
    assert.equal(new Set(tasks.map(task => task.id)).size, tasks.length);
    assert(tasks.every(task => typeof task.id === "string" && task.done === false));
    await request("/api/tasks", 400, "POST", '{"title":" "}');
    await request("/api/tasks/missing", 404, "PATCH", '{"done":true}');
    await Promise.all(tasks.map(task => request("/api/tasks/" + task.id, 200, "PATCH", '{"done":true}')));
    await stop();
    await start();
    const persisted = await request("/api/tasks", 200);
    assert.deepEqual(persisted.map(task => task.title).sort(), ["Day", "Night", "Relief"]);
    assert(persisted.every(task => task.done));
  } finally {
    if (server?.listening) await stop();
    await rm(directory, {recursive: true, force: true});
  }
});
