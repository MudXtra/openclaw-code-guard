import type { CompactionProviderLike } from "../../src/provider.ts";
import type { SummarizeParams } from "../../src/types.ts";

export interface HostOutcome {
  source: "provider" | "fallback";
  summary: string;
  warnings: string[];
}

/**
 * Mirrors the host snippet in openclaw 2026.11.3 dist/builtin-openclaw-Cn6kyo4Z.mjs (compaction safeguard):
 *
 *   try { const r = await provider.summarize({...});
 *         if (typeof r === "string" && r.trim()) return use(r);
 *         warn("returned empty result, falling back to LLM") }
 *   catch (err) { if (signal?.aborted) throw err; warn("failed, falling back to LLM: ...") }
 *   ...built-in LLM summary...
 */
export async function hostCompact(
  provider: CompactionProviderLike,
  params: SummarizeParams,
  builtin: () => Promise<string> | string,
): Promise<HostOutcome> {
  const warnings: string[] = [];
  try {
    const providerResult = await provider.summarize({
      messages: params.messages,
      ...(params.signal ? { signal: params.signal } : {}),
      ...(params.customInstructions ? { customInstructions: params.customInstructions } : {}),
      ...(params.summarizationInstructions ? { summarizationInstructions: params.summarizationInstructions } : {}),
      ...(params.previousSummary ? { previousSummary: params.previousSummary } : {}),
    });
    if (typeof providerResult === "string" && providerResult.trim()) return { source: "provider", summary: providerResult, warnings };
    warnings.push(`Compaction provider "${provider.id}" returned empty result, falling back to LLM.`);
  } catch (err) {
    if (params.signal?.aborted) throw err;
    warnings.push(`Compaction provider "${provider.id}" failed, falling back to LLM: ${err instanceof Error ? err.message : String(err)}`);
  }
  return { source: "fallback", summary: await builtin(), warnings };
}

export const MAX_SUMMARY_CHARS = 16_000;
const SUMMARY_TRUNCATED_MARKER = "\n\n[Compaction summary truncated to fit budget]";

/**
 * Mirrors the installed host's summary budget (dist/agent-core-Cw_X2W2Y.mjs summary-budget.ts:
 * capCompactionSummary + builtin-openclaw-Cn6kyo4Z.mjs budgetCompactionSummary): when the body is
 * over budget the body slot is ceil(maxChars/2); below 46 chars the text is cut to a pure prefix,
 * otherwise the prefix is kept to slot-46 chars and the truncation marker is appended.
 */
export function hostPersistedSummary(providerText: string, maxChars: number = MAX_SUMMARY_CHARS): string {
  if (maxChars <= 0 || providerText.length <= maxChars) return providerText;
  const bodySlot = Math.min(providerText.length, Math.max(1, Math.ceil(maxChars / 2)));
  if (bodySlot < 46) return providerText.slice(0, bodySlot);
  return `${providerText.slice(0, bodySlot - 46)}${SUMMARY_TRUNCATED_MARKER}`;
}
