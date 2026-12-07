import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { homedir } from "node:os";

const usage = "Usage: build_and_run [--docker=true|false] [--ollama=true|false]";
const args = process.argv.slice(2);
if (args.length === 1 && ["--help", "-h"].includes(args[0])) {
  console.log(usage);
  process.exit(0);
}

const flags = new Map();
while (args.length) {
  const arg = args.shift();
  const match = /^--(docker|ollama)(?:=(.*))?$/.exec(arg);
  const value = match && (match[2]?.trim() || args.shift());
  if (!match || !["true", "false"].includes(value) || flags.has(match[1])) {
    console.error(usage);
    process.exit(2);
  }
  flags.set(match[1], value);
}

const root = fileURLToPath(new URL("../", import.meta.url));
const windows = process.platform === "win32";
if (!windows && process.platform !== "linux") throw new Error("Supported hosts: Windows and Linux.");
const docker = flags.get("docker") === "true";
const backendArgs = ["--ollama=" + (flags.get("ollama") || "false")];
const env = { ...process.env, SOVEREIGN_AGENT_MODE: docker ? "docker" : "native", SOVEREIGN_HOST_WORKSPACE: root };

const state = env.SOVEREIGN_STATE_DIR || join(homedir(), ".local/share/sovereign-backend");
env.SOVEREIGN_ROUTING_DIR = join(state, "state");
if (docker) {
  env.SOVEREIGN_CONTAINER_OLLAMA_URL = flags.get("ollama") === "true" ? "http://ollama:11434" :
    env.SOVEREIGN_OLLAMA_URL || "http://host.docker.internal:11434";
}

function step(component, name, args = [], extra = {}) {
  const scripts = join(root, "src", component, "scripts");
  const script = windows ? join(scripts, "Windows", name + ".ps1") : join(scripts, "Linux/ubuntu22.04", name + ".sh");
  const command = windows ? "powershell.exe" : "bash";
  const prefix = windows ? ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File"] : [];
  const result = spawnSync(command, [...prefix, script, ...args], { cwd: root, env: { ...env, ...extra }, stdio: "inherit" });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}

const suffix = docker ? ".docker" : "";
step("backend", "build" + suffix, backendArgs);
step("frontend", "build", [], { SOVEREIGN_NATIVE_CLI_BUILT: docker ? "0" : "1" });
step("backend", "run" + suffix, backendArgs, { SOVEREIGN_BACKGROUND: "1" });
step("frontend", "run");
