import { buildJsonPluginConfigSchema, definePluginEntry } from "openclaw/plugin-sdk/plugin-entry";
import { CONFIG_SCHEMA, resolveConfig } from "./config.ts";
import { createProvider } from "./provider.ts";
import type { CompleteFn } from "./types.ts";

export { CONFIG_SCHEMA, resolveConfig } from "./config.ts";
export { createProvider, CodeGuardCore } from "./provider.ts";

export default definePluginEntry({
  id: "code-guard",
  name: "Code Guard",
  description:
    "Compaction provider that moves fenced code blocks into content-addressed artifacts so summaries cannot corrupt code.",
  configSchema: buildJsonPluginConfigSchema(CONFIG_SCHEMA as unknown as Parameters<typeof buildJsonPluginConfigSchema>[0]),
  register(api) {
    const config = resolveConfig(api.pluginConfig);
    const complete: CompleteFn = async (req) => {
      const res = await api.runtime.llm.complete({
        messages: req.messages,
        ...(req.systemPrompt ? { systemPrompt: req.systemPrompt } : {}),
        ...(req.purpose ? { purpose: req.purpose } : {}),
        ...(req.maxTokens ? { maxTokens: req.maxTokens } : {}),
        ...(req.temperature !== undefined ? { temperature: req.temperature } : {}),
        ...(req.signal ? { signal: req.signal } : {}),
      });
      return { text: res.text };
    };
    api.registerCompactionProvider(createProvider({ complete, logger: api.logger, config }));
  },
});
