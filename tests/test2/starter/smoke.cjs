const { spawnSync } = require("node:child_process");
const { join } = require("node:path");
const { tmpdir } = require("node:os");
const { mkdtempSync, rmSync } = require("node:fs");

const dir = mkdtempSync(join(tmpdir(), "monitor-build-"));
try {
  const windows = process.platform === "win32";
  const exe = join(dir, windows ? "monitor.exe" : "monitor");
  const run = (program, args) => {
    const child = spawnSync(program, args, { cwd: dir, stdio: "inherit" });
    if (child.error) throw child.error;
    if (child.status !== 0) process.exitCode = child.status || 1;
  };
  const sources = [join(__dirname, "monitor.c"), join(__dirname, "smoke.c")];
  run(windows ? "cl" : "cc", windows ? ["/nologo", "/std:c11", "/W4", "/WX", ...sources, "/Fe:" + exe]
    : ["-std=c11", "-Wall", "-Wextra", "-Werror", ...sources, "-o", exe]);
  if (!process.exitCode) run(exe, []);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
