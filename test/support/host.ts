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
