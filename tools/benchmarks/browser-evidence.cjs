// A public check can opt into a bounded accessibility snapshot without changing its assertions.
const fs = require("node:fs");
const playwright = require(process.env.SOVEREIGN_BROWSER_DRIVER || "playwright");
const observed = new Set();
const chromium = new Proxy(playwright.chromium, {
  get(target, key) {
    if (key !== "launch") return Reflect.get(target, key);
    return async (...options) => {
      const browser = await target.launch(...options);
      const close = browser.close.bind(browser);
      browser.close = async (...args) => {
        try {
          for (const page of browser.contexts().flatMap(context => context.pages()).slice(0, 2)) {
            if (!["127.0.0.1", "localhost", "[::1]"].includes(new URL(page.url()).hostname)) continue;
            const snapshot = await page.locator("body").ariaSnapshot({timeout: 1500});
            if (snapshot) observed.add(snapshot.slice(0, 1800));
          }
        } catch { /* The check's own outcome takes precedence if a page already closed. */ }
        return close(...args);
      };
      return browser;
    };
  },
});
process.on("exit", code => {
  if (code) for (const snapshot of observed) {
    fs.writeSync(2, "Observed accessibility tree before browser close: " + JSON.stringify(snapshot) + "\n");
  }
});
module.exports = new Proxy(playwright, {get: (target, key) => key === "chromium" ? chromium : Reflect.get(target, key)});
