import { resolveRoot } from "./artifacts.ts";
import { DEFAULT_CONFIG, CodeGuardError, type GuardConfig } from "./types.ts";

/** JSON schema for plugins.entries.code-guard.config (kept identical to openclaw.plugin.json#configSchema; a test enforces it). */
export const CONFIG_SCHEMA = {
  type: "object",
  additionalProperties: false,
  properties: {
    enabled: { type: "boolean", default: true },
    artifactRoot: {
      type: "string",
      default: DEFAULT_CONFIG.artifactRoot,
      description: "Single shared root for code-guard-<32hex>.json bulk files (~ expanded, resolved to absolute).",
    },
    maxSummaryTokens: { type: "integer", minimum: 256, maximum: 32768, default: DEFAULT_CONFIG.maxSummaryTokens },
  },
} as const;

/**
 * Keys removed by the option-2 build contract. Their presence in an existing config must fail
 * validation until an approved migration removes them — schema validation failures are never
 * silently ignored. `llmModel` was added by 3c9be50 and is removed again here: the spec fixes the
 * model at gatekeeper/chat, so it is not configurable.
 */
export const REMOVED_KEYS: readonly string[] = [
  "mode",
  "agents",
  "artifactBase",
  "retentionDays",
  "pressureDays",
  "maxRootMb",
  "maxInlineLines",
  "maxSummaryChars",
  "sessionBucket",
  "activeMessages",
  "maxActiveBlocks",
  "llmModel",
];

/** Throws CodeGuardError listing removed/unknown keys and mistyped values; returns void otherwise. */
export function validateConfig(raw: Record<string, unknown> | undefined): void {
  const r = raw ?? {};
  const removedSet = new Set(REMOVED_KEYS);
  const known = new Set(Object.keys(CONFIG_SCHEMA.properties));
  const removed = Object.keys(r).filter((k) => removedSet.has(k));
  const unknown = Object.keys(r).filter((k) => !known.has(k) && !removedSet.has(k));
  const parts: string[] = [];
  if (removed.length) parts.push(`removed key(s): ${removed.join(", ")}`);
  if (unknown.length) parts.push(`unknown key(s): ${unknown.join(", ")}`);
  if (parts.length) throw new CodeGuardError(`code-guard config requires an approved migration - ${parts.join("; ")}`, "config");
  if (r["enabled"] !== undefined && typeof r["enabled"] !== "boolean") {
    throw new CodeGuardError("code-guard config: enabled must be a boolean", "config");
  }
  if (r["artifactRoot"] !== undefined && typeof r["artifactRoot"] !== "string") {
    throw new CodeGuardError("code-guard config: artifactRoot must be a string", "config");
  }
  const tokens = r["maxSummaryTokens"];
  if (tokens !== undefined && !(typeof tokens === "number" && Number.isInteger(tokens) && tokens >= 256 && tokens <= 32768)) {
    throw new CodeGuardError("code-guard config: maxSummaryTokens must be an integer in 256..32768", "config");
  }
}

export function resolveConfig(raw: Record<string, unknown> | undefined): GuardConfig {
  validateConfig(raw);
  const r = raw ?? {};
  const artifactRoot = typeof r["artifactRoot"] === "string" && r["artifactRoot"].trim() ? r["artifactRoot"].trim() : DEFAULT_CONFIG.artifactRoot;
  // Review L2: refuse relative, `/`, HOME and any other ancestor of `~/.openclaw` at config
  // resolution (CodeGuardError category config), so no provider is registered and the sweep is
  // never scheduled or run for such a root.
  resolveRoot(artifactRoot);
  return {
    enabled: typeof r["enabled"] === "boolean" ? r["enabled"] : DEFAULT_CONFIG.enabled,
    artifactRoot,
    maxSummaryTokens:
      typeof r["maxSummaryTokens"] === "number"
        ? Math.min(32768, Math.max(256, Math.trunc(r["maxSummaryTokens"])))
        : DEFAULT_CONFIG.maxSummaryTokens,
  };
}
