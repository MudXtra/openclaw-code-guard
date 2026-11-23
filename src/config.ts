import { DEFAULT_CONFIG, type GuardConfig } from "./types.ts";

/** JSON schema for plugins.entries.code-guard.config (kept identical to openclaw.plugin.json#configSchema; a test enforces it). */
export const CONFIG_SCHEMA = {
  type: "object",
  additionalProperties: false,
  properties: {
    enabled: { type: "boolean", default: true },
    artifactRoot: { type: "string", default: DEFAULT_CONFIG.artifactRoot, description: "Directory for content-addressed code artifacts (~ expanded)." },
    maxInlineLines: { type: "integer", minimum: 0, maximum: 400, default: DEFAULT_CONFIG.maxInlineLines },
    sessionBucket: { type: "string", description: "Optional fixed artifact sub-directory; derived automatically when omitted." },
    activeMessages: { type: "integer", minimum: 1, maximum: 100, default: DEFAULT_CONFIG.activeMessages },
    maxActiveBlocks: { type: "integer", minimum: 0, maximum: 100, default: DEFAULT_CONFIG.maxActiveBlocks },
    maxSummaryTokens: { type: "integer", minimum: 256, maximum: 32768, default: DEFAULT_CONFIG.maxSummaryTokens },
  },
} as const;

function int(v: unknown, d: number, min: number, max: number): number {
  return typeof v === "number" && Number.isFinite(v) ? Math.min(max, Math.max(min, Math.trunc(v))) : d;
}

export function resolveConfig(raw: Record<string, unknown> | undefined): GuardConfig {
  const r = raw ?? {};
  const cfg: GuardConfig = {
    ...DEFAULT_CONFIG,
    enabled: typeof r["enabled"] === "boolean" ? r["enabled"] : DEFAULT_CONFIG.enabled,
    artifactRoot: typeof r["artifactRoot"] === "string" && r["artifactRoot"].trim() ? r["artifactRoot"].trim() : DEFAULT_CONFIG.artifactRoot,
    maxInlineLines: int(r["maxInlineLines"], DEFAULT_CONFIG.maxInlineLines, 0, 400),
    activeMessages: int(r["activeMessages"], DEFAULT_CONFIG.activeMessages, 1, 100),
    maxActiveBlocks: int(r["maxActiveBlocks"], DEFAULT_CONFIG.maxActiveBlocks, 0, 100),
    maxSummaryTokens: int(r["maxSummaryTokens"], DEFAULT_CONFIG.maxSummaryTokens, 256, 32768),
  };
  if (typeof r["sessionBucket"] === "string" && r["sessionBucket"].trim()) cfg.sessionBucket = r["sessionBucket"].trim();
  return cfg;
}
