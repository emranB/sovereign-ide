const assert = require("node:assert/strict");
const { readFile, mkdtemp, rm } = require("node:fs/promises");
const { createServer } = require("node:http");
const { tmpdir } = require("node:os");
const { join } = require("node:path");

function stubAPI() {
  let tasks = [];
  const assets = {
    "/": ["index.html", "text/html"],
    "/app.js": ["app.js", "application/javascript"],
    "/style.css": ["style.css", "text/css"],
  };
  return createServer((request, response) => {
    void serve(request, response).catch(() => {
      response.writeHead(500).end();
    });
  });
  async function serve(request, response) {
    if (Object.hasOwn(assets, request.url)) {
      const [name, type] = assets[request.url];
      const content = await readFile(join(__dirname, "public", name));
      response.writeHead(200, {"content-type": type}).end(content);
      return;
    }
    const { method, url } = request;
    const json = (status, value) => response.writeHead(status, {"content-type": "application/json"}).end(JSON.stringify(value));
    if (method === "GET" && url === "/api/tasks") return json(200, tasks);
    const body = [];
    for await (const chunk of request) body.push(chunk);
    if (method === "POST" && url === "/api/tasks") {
      const { title } = JSON.parse(Buffer.concat(body));
      if (typeof title !== "string" || !title.trim()) return json(400, {error: "Title is required"});
      const task = { id: String(tasks.length + 1), title: title.trim(), done: false };
      tasks = [...tasks, task];
      return json(201, task);
    }
    if (method === "PATCH" && url.startsWith("/api/tasks/")) {
      const task = tasks.find(task => url === "/api/tasks/" + task.id);
      if (!task) return json(404, {error: "Task not found"});
      task.done = JSON.parse(Buffer.concat(body)).done;
      return json(200, task);
    }
    return json(404, {error: "Not found"});
  }
}

async function main() {
  const directory = await mkdtemp(join(tmpdir(), "shift-browser-"));
  let server, browser;
  try {
    server = process.argv.includes("--stub") ? stubAPI() :
      (await import("./server.mjs")).createServer({file: join(directory, "tasks.json")});
    await new Promise((done, reject) => server.listen(0, "127.0.0.1", done).once("error", reject));
    const { chromium } = require(process.env.SOVEREIGN_PLAYWRIGHT_PATH || "playwright");
    const executablePath = process.env.SOVEREIGN_BROWSER_EXECUTABLE;
    browser = await chromium.launch({
      executablePath,
      channel: executablePath ? undefined :
        process.env.SOVEREIGN_BROWSER_CHANNEL || (process.platform === "win32" ? "msedge" : undefined),
      headless: true,
    });
    const page = await browser.newPage();
    page.setDefaultTimeout(6000);
    await page.goto("http://127.0.0.1:" + server.address().port);
    const title = "<strong>Evening shift</strong>";
    await page.getByRole("textbox", {name: "Title"}).fill(title);
    await page.getByRole("button", {name: "Add task"}).click();
    const item = page.getByRole("checkbox", {name: title, exact: true});
    await item.waitFor();
    assert.equal(await page.locator("#tasks strong").count(), 0, "Render titles as text");
    const saved = page.waitForResponse(response =>
      response.request().method() === "PATCH" && response.url().includes("/api/tasks/") && response.ok());
    await item.check();
    await saved;
    await page.reload();
    await item.waitFor();
    assert.equal(await item.isChecked(), true, "Keep the updated done state after refresh");
    console.log("Browser creation, safe rendering, update and refresh passed");
  } finally {
    await browser?.close();
    if (server?.listening) await new Promise(resolve => server.close(resolve));
    await rm(directory, {recursive: true, force: true});
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
