import { readFileSync } from "node:fs";

const source = JSON.parse(readFileSync(new URL("../kilo.jsonc", import.meta.url), "utf8"));
const endpoint = "http://127.0.0.1:11434";
const { permission } = source;
const { "test/*": integrationFixture, ...edit } = permission.edit;

const local = {
  model: source.model,
  small_model: source.small_model,
  memory_model: source.memory_model,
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
    enabled: false,
    ollama: { baseUrl: endpoint },
  },
  snapshot: source.snapshot,
  share: source.share,
  permission: { ...permission, edit },
};

process.stdout.write(JSON.stringify(local, null, 2) + "\n");
