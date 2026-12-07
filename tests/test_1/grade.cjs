const assert = require("node:assert/strict");
const { mkdtemp, rm } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { resolve, join } = require("node:path");
const { pathToFileURL } = require("node:url");

async function grade() {
  const { createServer } = await import(pathToFileURL(resolve(process.argv[2], "server.mjs")));
  const directory = await mkdtemp(join(tmpdir(), "shift-board-grade-"));
  const file = join(directory, "tasks.json");
  let server, browser;
  async function start() {
    server = createServer({ file });
    await new Promise((done, reject) => server.listen(0, "127.0.0.1", done).once("error", reject));
    return "http://127.0.0.1:" + server.address().port;
  }
  async function stop() {
    if (server?.listening) await new Promise(done => server.close(done));
  }
  try {
    let url = await start();
    async function request(path, status, method = "GET", body) {
      const response = await fetch(url + path, {
        method, ...(body === undefined ? {} : { body, headers: { "content-type": "application/json" } }),
        signal: AbortSignal.timeout(8000),
      });
      assert.equal(response.status, status, method + " " + path);
      return status < 400 ? response.json() : undefined;
    }
    assert.deepEqual(await request("/api/tasks", 200), []);
    await request("/api/tasks", 400, "POST", "{");
    await request("/api/tasks", 400, "POST", '{"title":" "}');
    await request("/api/tasks", 400, "POST", '{"title":0}');
    const tasks = await Promise.all(Array.from({length: 8}, (_, index) =>
      request("/api/tasks", 201, "POST", JSON.stringify({title: "  Task " + index + "  "})),
    ));
    assert.equal(new Set(tasks.map(task => task.id)).size, tasks.length);
    for (const [index, task] of tasks.entries()) {
      assert.equal(typeof task.id, "string");
      assert.equal(task.done, false);
      assert.equal(task.title, "Task " + index);
    }
    await request("/api/tasks/no-such-item", 404, "PATCH", '{"done":true}');
    await request("/api/tasks/" + tasks[0].id, 400, "PATCH", '{"done":"true"}');
    const changed = await Promise.all(tasks.map(task =>
      request("/api/tasks/" + task.id, 200, "PATCH", '{"done":true}'),
    ));
    assert(changed.every(task => task.done === true));
    await stop();
    url = await start();
    const persisted = await request("/api/tasks", 200);
    assert.equal(persisted.length, tasks.length);
    assert.deepEqual(new Set(persisted.map(task => task.id)), new Set(tasks.map(task => task.id)));
    assert(persisted.every(task => task.done === true));

    const { chromium } = require(process.env.SOVEREIGN_PLAYWRIGHT_PATH || "playwright");
    const executablePath = process.env.SOVEREIGN_BROWSER_EXECUTABLE;
    browser = await chromium.launch({
      executablePath,
      channel: executablePath ? undefined :
        process.env.SOVEREIGN_BROWSER_CHANNEL || (process.platform === "win32" ? "msedge" : undefined),
      headless: true,
    });
    const page = await browser.newPage({ viewport: {width: 900, height: 720} });
    await page.goto(url);
    const title = "<em>literal title</em>";
    await page.getByRole("textbox", { name: "Title" }).fill(title);
    await page.getByRole("button", { name: "Add task" }).click();
    const box = page.getByRole("checkbox", { name: title, exact: true });
    await box.waitFor({timeout: 6000});
    assert.equal(await page.locator("#tasks em").count(), 0);
    const updated = page.waitForResponse(response =>
      response.request().method() === "PATCH" && response.url().includes("/api/tasks/") && response.ok(),
    );
    await box.check();
    await updated;
    await page.waitForFunction(() => Array.from(document.querySelectorAll("#tasks input")).every(input => input.checked));
    await page.reload();
    await box.waitFor({timeout: 6000});
    assert(await box.isChecked());
    if (process.env.SOVEREIGN_TEST_SCREENSHOT) await page.screenshot({path: process.env.SOVEREIGN_TEST_SCREENSHOT});
    console.log("API concurrency, persistence, validation and browser flow passed");
  } finally {
    await browser?.close();
    await stop();
    await rm(directory, {recursive: true, force: true});
  }
}
grade().catch(error => { console.error(error); process.exitCode = 1; });
