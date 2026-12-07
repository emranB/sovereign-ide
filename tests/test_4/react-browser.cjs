const fs = require("node:fs");
const path = require("node:path");
const { chromium } = require(process.env.SOVEREIGN_PLAYWRIGHT_PATH || "playwright");

async function grade() {
  const browser = await chromium.launch({ headless: true, executablePath: process.env.SOVEREIGN_BROWSER_EXECUTABLE });
  try {
    const page = await browser.newPage();
    await page.goto("http://127.0.0.1:6767/", { timeout: 20000 });
    const heading = page.getByRole("heading", { name: "Sovereign says hello", exact: true });
    await heading.first().waitFor({ state: "visible", timeout: 15000 });
    const title = await page.title();
    fs.writeFileSync(path.join(process.argv[2], "browser.html"), await page.content());
    await page.screenshot({ path: path.join(process.argv[2], "browser.png") });
    if (title !== "Sovereign Test App") throw Error("Unexpected browser title: " + title);
    console.log(JSON.stringify({ title, heading: await heading.first().innerText() }));
  } finally {
    await browser.close();
  }
}
grade().catch(error => { console.error(error); process.exitCode = 1; });
