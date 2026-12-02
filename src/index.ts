import { buildJsonPluginConfigSchema, definePluginEntry } from "openclaw/plugin-sdk/plugin-entry";
import path from "node:path";
import { resolveRoot } from "./artifacts.ts";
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
        ...(req.model ?? config.llmModel ? { model: req.model ?? config.llmModel } : {}),
        ...(req.systemPrompt ? { systemPrompt: req.systemPrompt } : {}),
        ...(req.purpose ? { purpose: req.purpose } : {}),
        ...(req.maxTokens ? { maxTokens: req.maxTokens } : {}),
        ...(req.temperature !== undefined ? { temperature: req.temperature } : {}),
        ...(req.signal ? { signal: req.signal } : {}),
      });
      return res;
    };
    if (config.agents.length === 0) {
      api.registerCompactionProvider(createProvider({ complete, logger: api.logger, config }));
      return;
    }
    // One provider per agent: the host selects by id from that agent's own compaction.provider, and the
    // summarize() call carries no agent identity, so the id is the only per-agent channel.
    const base = resolveRoot(config.artifactBase);
    for (const agent of config.agents) {
      const root = path.join(base, agent);
      api.registerCompactionProvider(
        createProvider({ id: `code-guard-${agent}`, complete, logger: api.logger, config: { ...config, artifactRoot: root } }),
      );
    }
  },
});
