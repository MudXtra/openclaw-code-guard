import { resolveRoot } from "./artifacts.ts";
import { buildBulkFile, publishBulkFile, serializeBulkFile } from "./bulk.ts";
import { extractCode, type CodeBlock, type Extraction } from "./extract.ts";
import { renderReferenceLines } from "./references.ts";
import { buildPrompt, GUARD_MODEL } from "./summarize.ts";
import { validateModelOutput } from "./validate.ts";
import { CodeGuardError, type CompleteFn, type GuardConfig, type Logger, type SummarizeParams } from "./types.ts";
import type { AgentMessage } from "./types.ts";

export interface ProviderDeps {
  complete: CompleteFn;
  logger: Logger;
  config: GuardConfig;
}

export interface DetailedResult {
  /** Exactly what the provider returns to the host (and what the host persists). */
  text: string;
  /** Absolute path of the bulk file published by this compaction. */
  bulkPath: string;
  blocks: CodeBlock[];
  reducedMessages: AgentMessage[];
  reducedPreviousSummary?: string;
  /** Regenerated prior-reference wrapper lines (between the file line and the model text). */
  referenceLines: string[];
  /** Raw model output (before the plugin's prefix). */
  rawOutput: string;
}

/** Re-throw the caller's abort (preserving signal.reason) if the signal has fired. */
function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) signal.throwIfAborted();
}

export class CodeGuardCore {
  private readonly deps: ProviderDeps;
  constructor(deps: ProviderDeps) {
    this.deps = deps;
  }

  /**
   * One compaction, one bulk file, one completion. Any non-abort failure throws so the host
   * writes its normal summary of the ORIGINAL messages; caller abort propagates untouched.
   */
  async run(params: SummarizeParams): Promise<DetailedResult> {
    const { complete, logger, config } = this.deps;
    const signal = params.signal;
    if (!config.enabled) throw new CodeGuardError("code-guard is disabled by config", "disabled");
    throwIfAborted(signal);

    const extraction: Extraction = extractCode(params.messages, params.previousSummary);
    throwIfAborted(signal);

    const root = resolveRoot(config.artifactRoot);
    const bulkPath = await publishBulkFile(root, serializeBulkFile(buildBulkFile(extraction.blocks)));
    throwIfAborted(signal);

    const referenceLines = await renderReferenceLines(params.previousSummary, root);
    throwIfAborted(signal);

    const prompt = buildPrompt(extraction, params, config, bulkPath);
    let raw: string;
    try {
      const res = await complete({
        messages: [{ role: "user", content: prompt.user }],
        systemPrompt: prompt.system,
        model: GUARD_MODEL,
        purpose: "code-guard.summary",
        maxTokens: config.maxSummaryTokens,
        temperature: 0.2,
        ...(signal ? { signal } : {}),
      });
      raw = typeof res?.text === "string" ? res.text : "";
    } catch (err) {
      // Abort must propagate untouched; any other failure also throws so the host can fall back.
      throwIfAborted(signal);
      throw err;
    }
    throwIfAborted(signal);

    const validation = validateModelOutput(raw);
    if (!validation.ok) {
      logger.warn(`code-guard: model output rejected (${validation.reason}); host will fall back`);
      throw new CodeGuardError(`model output rejected: ${validation.reason}`, "output");
    }
    logger.info(`code-guard: published bulk file with ${extraction.blocks.length} block(s)`);

    const text = [`Code guard file: ${bulkPath}`, ...referenceLines, raw].join("\n");
    const result: DetailedResult = {
      text,
      bulkPath,
      blocks: extraction.blocks,
      reducedMessages: extraction.reducedMessages,
      referenceLines,
      rawOutput: raw,
    };
    if (extraction.reducedPreviousSummary !== undefined) result.reducedPreviousSummary = extraction.reducedPreviousSummary;
    return result;
  }
}

export interface CompactionProviderLike {
  id: string;
  label: string;
  summarize(params: SummarizeParams): Promise<string>;
}

/** The single `code-guard` provider (option 2: one shared root, no per-agent providers). */
export function createProvider(deps: ProviderDeps): CompactionProviderLike & { core: CodeGuardCore } {
  const core = new CodeGuardCore(deps);
  return {
    id: "code-guard",
    label: "Code Guard (fence-safe compaction)",
    core,
    async summarize(params) {
      return (await core.run(params)).text;
    },
  };
}
