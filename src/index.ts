import { buildJsonPluginConfigSchema, definePluginEntry } from "openclaw/plugin-sdk/plugin-entry";
import { resolveRoot } from "./artifacts.ts";
import { CONFIG_SCHEMA, resolveConfig } from "./config.ts";
import { sweepRetention } from "./gc.ts";
import { createProvider } from "./provider.ts";
import { GUARD_MODEL } from "./summarize.ts";
import type { CompleteFn } from "./types.ts";

export { CONFIG_SCHEMA, resolveConfig } from "./config.ts";
export { createProvider, CodeGuardCore } from "./provider.ts";

const SWEEP_EVERY_MS = 3_600_000;

export default definePluginEntry({
  id: "code-guard",
  name: "Code Guard",
  description:
    "Compaction provider that moves fenced code and long tool-call arguments into per-compaction bulk files so summaries cannot corrupt code.",
  configSchema: buildJsonPluginConfigSchema(CONFIG_SCHEMA as unknown as Parameters<typeof buildJsonPluginConfigSchema>[0]),
  register(api) {
    const config = resolveConfig(api.pluginConfig);
    const complete: CompleteFn = async (req) => {
      const res = await api.runtime.llm.complete({
        messages: req.messages,
        ...(req.model ? { model: req.model } : {}),
        ...(req.systemPrompt ? { systemPrompt: req.systemPrompt } : {}),
        ...(req.purpose ? { purpose: req.purpose } : {}),
        ...(req.maxTokens ? { maxTokens: req.maxTokens } : {}),
        ...(req.temperature !== undefined ? { temperature: req.temperature } : {}),
        ...(req.signal ? { signal: req.signal } : {}),
      });
      return res;
    };
    // Option 2: exactly one provider, one shared root; the model is fixed at GUARD_MODEL.
    api.registerCompactionProvider(createProvider({ complete, logger: api.logger, config }));

    // Retention service: startup + hourly sweep, host-owned scheduler lifecycle.
    const root = resolveRoot(config.artifactRoot);
    let handle: { cancel: () => void; stop: () => Promise<void> } | undefined;
    api.registerService({
      id: "code-guard-retention",
      apiVersion: 2,
      start: ({ scheduler }) => {
        handle = scheduler.schedule({
          id: "code-guard-retention-sweep",
          delayMs: 0,
          everyMs: SWEEP_EVERY_MS,
          run: () => sweepRetention(root, { apply: true }),
        });
      },
      stop: async () => {
        const h = handle;
        handle = undefined;
        await h?.stop();
      },
    });
  },
});

export { GUARD_MODEL };
