const { spawnSync } = require("node:child_process");
const { join } = require("node:path");
const result = spawnSync("python3", [join(__dirname, "smoke.py")], { stdio: "inherit" });
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
