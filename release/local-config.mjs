import { readFileSync } from "node:fs";

const source = JSON.parse(readFileSync(new URL("../kilo.jsonc", import.meta.url), "utf8"));
const [modelClass = "gemma", customPath] = process.argv.slice(2);
const endpoint = "http://127.0.0.1:11434";

const configured = process.env.SOVEREIGN_OLLAMA_CONTEXT_LENGTH;
if (configured !== undefined) {
  const context = Number(configured);
  if (!Number.isSafeInteger(context) || context <= 2048) {
    throw new Error("SOVEREIGN_OLLAMA_CONTEXT_LENGTH must be an integer larger than the configured response budget (2048).");
  }
  for (const [name, model] of Object.entries(source.provider.ollama.models)) {
    if (/^(gemma|qwen)/i.test(name) && model.limit?.output === 2048) model.limit.context = context;
  }
}
const qwen = "ollama/qwen3.5:4b";
const classes = {
  gemma: {},
  qwen: {
    model: qwen, small_model: qwen, memory_model: qwen,
    indexing: { provider: "ollama", model: "qwen3-embedding:sovereign-8k", dimension: 1024 },
  },
};
let selection;
if (modelClass === "custom" && customPath) {
  const custom = JSON.parse(readFileSync(customPath, "utf8"));
  const { model, small_model, memory_model, indexing } = custom;
  if (![model, small_model, memory_model, indexing?.model].every(value => typeof value === "string" && value.trim()) ||
      !Number.isSafeInteger(indexing.dimension) || indexing.dimension < 1) {
    throw new Error("Custom class requires model, small_model, memory_model, indexing.model and indexing.dimension");
  }
  selection = { model, small_model, memory_model, indexing };
} else if (Object.hasOwn(classes, modelClass) && !customPath) {
  selection = classes[modelClass];
} else {
  throw new Error("Usage: node release/local-config.mjs [gemma|qwen|custom path/to/models.json]");
}
const { permission } = source;

const { indexing, ...models } = selection;
const local = {
  model: source.model,
  small_model: source.small_model,
  memory_model: source.memory_model,
  ...models,
  agent: source.agent,
  autoupdate: false,
  disabled_providers: source.disabled_providers,
  provider: {
    ollama: {
      ...source.provider.ollama,
      options: { baseURL: endpoint + "/v1" },
    },
  },
  indexing: {
    ...source.indexing,
    ...indexing,
    ollama: { baseUrl: endpoint },
  },
  snapshot: source.snapshot,
  share: source.share,
  permission,
};

process.stdout.write(JSON.stringify(local, null, 2) + "\n");
