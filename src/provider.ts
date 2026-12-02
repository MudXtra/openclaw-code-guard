import { resolveRoot } from "./artifacts.ts";
import { buildBulkFile, publishBulkFile, serializeBulkFile } from "./bulk.ts";
import { extractCode, type CodeBlock, type Extraction } from "./extract.ts";
import { HEADER_PREFIX, parsePriorHeader, renderHeaderReferenceLines } from "./references.ts";
import { buildPrompt, GUARD_MODEL, MAX_PROMPT_BYTES } from "./summarize.ts";
import { validateModelOutput } from "./validate.ts";
import {
  codeGuardError,
  CodeGuardError,
  type CompleteFn,
  type FailureCategory,
  type GuardConfig,
  type Logger,
  type SummarizeParams,
} from "./types.ts";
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

/**
 * Run one stage of the pipeline (amendment rule 5).
 *
 * A caller abort always wins: the original reason propagates unchanged and is never classified as a
 * fallback category. Any other failure leaves exactly one content-free line in the log and throws a
 * fresh `CodeGuardError` whose message and code are the stage category - never the original error,
 * cause, stack, response, path or content.
 */
async function attempt<T>(category: FailureCategory, signal: AbortSignal | undefined, logger: Logger, fn: () => T | Promise<T>): Promise<T> {
  let value: T;
  try {
    value = await fn();
  } catch (err) {
    // Amendment 2 D: when the caller signal is aborted, the caller's original abort reason wins
    // (unclassified, unlogged) even when a content-bearing stage failure races with the abort;
    // never rethrow the caught stage error here, because it can carry secrets the abort cannot.
    if (signal?.aborted) signal.throwIfAborted();
    const safe = err instanceof CodeGuardError && err.code === category ? err : codeGuardError(category);
    logger.error(`code-guard: ${category}`);
    throw safe;
  }
  if (signal?.aborted) signal.throwIfAborted();
  return value;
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
    if (signal?.aborted) signal.throwIfAborted(); // abort before anything else, never a category
    if (!config.enabled) {
      logger.error("code-guard: disabled");
      throw codeGuardError("disabled");
    }
    const root = resolveRoot(config.artifactRoot);

    // Rule 1: only the provenance block at character zero is the plugin's own writing; it is
    // consumed here so neither the extractor nor the model ever sees the previous header again.
    const header = await attempt("references", signal, logger, () => parsePriorHeader(params.previousSummary, root));
    const extraction: Extraction = await attempt("extraction", signal, logger, () => extractCode(params.messages, header.rest));
    const bulkPath = await attempt("storage", signal, logger, () => publishBulkFile(root, serializeBulkFile(buildBulkFile(extraction.blocks))));
    const referenceLines = await attempt("references", signal, logger, () => renderHeaderReferenceLines(header, root));
    const prompt = await attempt("prompt", signal, logger, () => buildPrompt(extraction, params, config, bulkPath));

    // Rule 4: one conservative byte cap on the exact prompt, checked before the single attempt.
    const promptBytes = Buffer.byteLength(prompt.system, "utf8") + Buffer.byteLength(prompt.user, "utf8");
    if (promptBytes > MAX_PROMPT_BYTES) {
      logger.error("code-guard: input-too-large");
      throw codeGuardError("input-too-large");
    }

    const rawOutput = await attempt("completion", signal, logger, async () => {
      const res = await complete({
        messages: [{ role: "user", content: prompt.user }],
        systemPrompt: prompt.system,
        model: GUARD_MODEL,
        purpose: "code-guard.summary",
        maxTokens: config.maxSummaryTokens,
        temperature: 0.2,
        ...(signal ? { signal } : {}),
      });
      return typeof res?.text === "string" ? res.text : "";
    });
    const validated = await attempt("output", signal, logger, () => {
      const validation = validateModelOutput(rawOutput);
      if (!validation.ok) throw codeGuardError("output");
      return rawOutput;
    });
    logger.info(`code-guard: published bulk file with ${extraction.blocks.length} block(s)`);

    // Amendment 2 A: the empty element renders exactly one blank LF-delimited line between the
    // header/wrapper run and the validated model text, even with zero wrappers. The parser stops
    // at that blank line next round, so the separator alone keeps model text out of the run.
    const text = [`${HEADER_PREFIX}${bulkPath}`, ...referenceLines, "", validated].join("\n");
    const result: DetailedResult = {
      text,
      bulkPath,
      blocks: extraction.blocks,
      reducedMessages: extraction.reducedMessages,
      referenceLines,
      rawOutput: validated,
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
