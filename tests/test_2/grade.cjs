const { spawnSync } = require("node:child_process");
const { mkdtempSync, rmSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join, resolve } = require("node:path");
const sandbox = mkdtempSync(join(tmpdir(), "monitor-grade-"));
const workspace = resolve(process.argv[2]);
const windows = process.platform === "win32";
const program = join(sandbox, windows ? "monitor.exe" : "monitor");
function run(command, args) {
  const result = spawnSync(command, args, { cwd: sandbox, stdio: "inherit", timeout: 20000 });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(command + " failed with exit code " + result.status);
}
try {
  const sources = [join(workspace, "monitor.c"), join(__dirname, "checks.c")];
  run(windows ? "cl" : "cc", windows
    ? ["/nologo", "/std:c11", "/W4", "/WX", "/I" + workspace, ...sources, "/Fe:" + program]
    : ["-std=c11", "-Wall", "-Wextra", "-Werror", "-fsanitize=undefined", "-fno-sanitize-recover=all",
      "-I", workspace, ...sources, "-o", program]);
  run(program, []);
  console.log("Firmware debounce, hysteresis, dwell, tick wraparound and reset passed");
} finally {
  rmSync(sandbox, { recursive: true, force: true });
}
