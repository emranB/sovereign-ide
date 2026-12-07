const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { _electron } = require(process.env.SOVEREIGN_PLAYWRIGHT_PATH || "playwright");

if (!process.argv[2]) throw Error("Usage: node ubuntu-models.cjs <Windows candidate directory>");
const candidate = path.resolve(process.argv[2]);
const gemmaOnly = process.argv.includes("--gemma-only");
const local = "http://127.0.0.1:11435";
const root = fs.mkdtempSync(path.join(os.tmpdir(), "sovereign-ubuntu-models-"));
const workspace = path.join(root, "workspace");
const profile = path.join(root, "profile");
fs.mkdirSync(workspace);

async function run() {
  const response = await fetch(local + "/api/tags", { signal: AbortSignal.timeout(6000) });
  assert(response.ok, "Ubuntu model inventory must respond over the Windows tunnel.");
  const inventory = (await response.json()).models.map(model => model.name);
  const gemma = "gemma4:e4b-it-q4_K_M";
  const qwen = "qwen3.5:4b";
  assert(inventory.includes(gemma), "The Ubuntu backend must have Gemma E4B installed.");
  if (!gemmaOnly) assert(inventory.includes(qwen));

  const ext = path.join(candidate, "resources", "app", "extensions", "sovereign-kilo");
  const config = JSON.parse(fs.readFileSync(path.join(ext, "sovereign.local.jsonc"), "utf8").replace(/^\uFEFF/, ""));
  config.provider.ollama.options.baseURL = local + "/v1";
  config.indexing.enabled = false;
  config.default_agent = "ask";
  config.permission = { "*": "deny" };
  const configPath = path.join(root, "kilo.json");
  fs.writeFileSync(configPath, JSON.stringify(config));
  const app = await _electron.launch({
    executablePath: path.join(candidate, "Sovereign IDE.exe"),
    args: ["--user-data-dir=" + profile, "--extensions-dir=" + profile + "/extensions", "--skip-welcome",
      "--disable-workspace-trust", workspace],
    env: {
      ...process.env,
      KILO_CONFIG: configPath,
      SOVEREIGN_BACKEND_LABEL: "Ubuntu Ollama",
      SOVEREIGN_BACKEND_LAUNCHER: "",
      SOVEREIGN_BACKEND_PEER: "",
      KILO_CONFIG_CONTENT: "{}",
      XDG_CONFIG_HOME: path.join(root, "kilo-config"),
      XDG_DATA_HOME: path.join(root, "kilo-data"),
    },
    timeout: 60000,
  });
  const page = await app.firstWindow();
  const chat = page.frameLocator('iframe.webview[src*="kilocode.kilo-code"]').frameLocator("iframe#active-frame");
  const log = path.join(root, "kilo-data", "kilo", "log", "opencode.log");
  const request = async (token, model) => {
    const prompt = chat.locator("textarea").last();
    await prompt.fill("Reply with exactly " + token + ". Do not edit any files or run any commands.");
    await prompt.press("Enter");
    await chat.getByText(token, { exact: true }).last().waitFor({ timeout: 180000 });
    const records = fs.readFileSync(log, "utf8").split(/\r?\n/);
    assert(records.some(line => line.includes("providerID=ollama modelID=" + model + " ")
      && line.includes("agent=ask mode=primary")), "Expected the Windows agent to request " + model);
    console.log(model + " replied through Ubuntu Ollama");
  };

  try {
    await chat.getByText("Backend not connected", { exact: true }).waitFor({timeout: 65000});
    await chat.getByRole("button", { name: "Backend connections" }).click();
    await chat.getByRole("button", { name: "Connect to configured endpoint" }).click();
    await chat.getByRole("button", { name: /Select model: Gemma 4 E4B/ }).waitFor({ timeout: 65000 });
    await request("TUNNEL_GEMMA_OK", gemma);
    await page.screenshot({path: path.join(root, "gemma-connected.png")});
    if (!gemmaOnly) {
      await chat.getByRole("button", { name: /Select model: Gemma 4 E4B/ }).click();
      await chat.getByRole("button", { name: "Qwen", exact: true }).click();
      await chat.getByRole("button", { name: /Select model: Qwen/ }).waitFor({ timeout: 45000 });
      const search = chat.locator(".model-selector-search");
      if (await search.isVisible()) await search.press("Escape");
      await request("TUNNEL_QWEN_OK", qwen);
    }
    assert.deepEqual(fs.readdirSync(workspace), []);
  } catch (err) {
    await page.screenshot({ path: path.join(root, "failure.png") }).catch(() => {});
    throw err;
  } finally {
    await app.close();
    console.log("Evidence:", root);
  }
}

run().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
