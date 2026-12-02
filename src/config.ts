import { DEFAULT_CONFIG, type GuardConfig } from "./types.ts";

/** JSON schema for plugins.entries.code-guard.config (kept identical to openclaw.plugin.json#configSchema; a test enforces it). */
export const CONFIG_SCHEMA = {
  type: "object",
  additionalProperties: false,
  properties: {
    enabled: { type: "boolean", default: true },
    mode: { type: "string", enum: ["model", "extractive"], default: DEFAULT_CONFIG.mode, description: "model = host LLM writes the summary; extractive = deterministic, no model call." },
    artifactRoot: { type: "string", default: DEFAULT_CONFIG.artifactRoot, description: "Artifact directory for the single shared provider (used only when agents is empty)." },
    agents: { type: "array", items: { type: "string", pattern: "^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$" }, uniqueItems: true, default: [], description: "Agent ids. Registers one provider code-guard-<agent> per id with its own artifact root <artifactBase>/<agent>." },
    artifactBase: { type: "string", default: DEFAULT_CONFIG.artifactBase, description: "Parent directory of the per-agent artifact roots (~ expanded)." },
    retentionDays: { type: "integer", minimum: 0, maximum: 3650, default: DEFAULT_CONFIG.retentionDays, description: "Delete artifacts unused for this many days on each compaction (0 = never delete by age)." },
    pressureDays: { type: "integer", minimum: 0, maximum: 3650, default: DEFAULT_CONFIG.pressureDays, description: "When the root exceeds maxRootMb, also delete artifacts unused for this many days, oldest first, until under the cap." },
    maxRootMb: { type: "integer", minimum: 0, maximum: 1048576, default: DEFAULT_CONFIG.maxRootMb, description: "Per-root size cap in MiB for the pressure rule (0 = off)." },
    maxInlineLines: { type: "integer", minimum: 0, maximum: 400, default: DEFAULT_CONFIG.maxInlineLines },
    maxSummaryChars: { type: "integer", minimum: 0, maximum: 16000, default: DEFAULT_CONFIG.maxSummaryChars, description: "Soft cap on the final summary size; largest inlined blocks are demoted to pointers above it (0 = off)." },
    sessionBucket: { type: "string", description: "Optional fixed artifact sub-directory; derived automatically when omitted." },
    llmModel: { type: "string", description: "Explicit model ref for api.runtime.llm.complete (e.g. \"gatekeeper/chat\"). Requires host llm.allowModelOverride=true and the ref in llm.allowedModels; omit to use the default agent model." },
    activeMessages: { type: "integer", minimum: 1, maximum: 100, default: DEFAULT_CONFIG.activeMessages },
    maxActiveBlocks: { type: "integer", minimum: 0, maximum: 100, default: DEFAULT_CONFIG.maxActiveBlocks },
    maxSummaryTokens: { type: "integer", minimum: 256, maximum: 32768, default: DEFAULT_CONFIG.maxSummaryTokens },
  },
} as const;

function int(v: unknown, d: number, min: number, max: number): number {
  return typeof v === "number" && Number.isFinite(v) ? Math.min(max, Math.max(min, Math.trunc(v))) : d;
}

export const AGENT_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export function resolveConfig(raw: Record<string, unknown> | undefined): GuardConfig {
  const r = raw ?? {};
  const cfg: GuardConfig = {
    ...DEFAULT_CONFIG,
    enabled: typeof r["enabled"] === "boolean" ? r["enabled"] : DEFAULT_CONFIG.enabled,
    mode: r["mode"] === "extractive" ? "extractive" : "model",
    agents: Array.isArray(r["agents"])
      ? [...new Set((r["agents"] as unknown[]).filter((a): a is string => typeof a === "string" && AGENT_ID.test(a)))]
      : [],
    artifactBase: typeof r["artifactBase"] === "string" && r["artifactBase"].trim() ? r["artifactBase"].trim() : DEFAULT_CONFIG.artifactBase,
    artifactRoot: typeof r["artifactRoot"] === "string" && r["artifactRoot"].trim() ? r["artifactRoot"].trim() : DEFAULT_CONFIG.artifactRoot,
    retentionDays: int(r["retentionDays"], DEFAULT_CONFIG.retentionDays, 0, 3650),
    pressureDays: int(r["pressureDays"], DEFAULT_CONFIG.pressureDays, 0, 3650),
    maxRootMb: int(r["maxRootMb"], DEFAULT_CONFIG.maxRootMb, 0, 1_048_576),
    maxInlineLines: int(r["maxInlineLines"], DEFAULT_CONFIG.maxInlineLines, 0, 400),
    maxSummaryChars: int(r["maxSummaryChars"], DEFAULT_CONFIG.maxSummaryChars, 0, 16000),
    activeMessages: int(r["activeMessages"], DEFAULT_CONFIG.activeMessages, 1, 100),
    maxActiveBlocks: int(r["maxActiveBlocks"], DEFAULT_CONFIG.maxActiveBlocks, 0, 100),
    maxSummaryTokens: int(r["maxSummaryTokens"], DEFAULT_CONFIG.maxSummaryTokens, 256, 32768),
  };
  if (typeof r["sessionBucket"] === "string" && r["sessionBucket"].trim()) cfg.sessionBucket = r["sessionBucket"].trim();
  if (typeof r["llmModel"] === "string" && r["llmModel"].trim()) cfg.llmModel = r["llmModel"].trim();
  return cfg;
}
