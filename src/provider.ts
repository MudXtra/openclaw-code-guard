import { computeActive } from "./active.ts";
import { extractAll, type ExtractionResult } from "./extract.ts";
import { rehydrate, type RehydrationResult } from "./rehydrate.ts";
import { buildPrompt, type PromptBuild } from "./summarize.ts";
import { CodeGuardError, type CompleteFn, type GuardConfig, type Logger, type SummarizeParams } from "./types.ts";
import { correctionNote, validateOutput, type ValidationOutcome } from "./validate.ts";

export interface ProviderDeps {
  complete: CompleteFn;
  logger: Logger;
  config: GuardConfig;
}

export interface Attempt {
  prompt: PromptBuild;
  rawOutput: string;
  validation: ValidationOutcome;
}

export interface DetailedResult {
  text: string;
  extraction: ExtractionResult;
  active: Set<string>;
  attempts: Attempt[];
  rehydration: RehydrationResult;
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

  async run(params: SummarizeParams): Promise<DetailedResult> {
    const { complete, logger, config } = this.deps;
    const signal = params.signal;
    if (!config.enabled) throw new CodeGuardError("code-guard is disabled by config", "disabled");
    throwIfAborted(signal);

    let extraction: ExtractionResult;
    try {
      extraction = await extractAll(params.messages, params.previousSummary, config);
    } catch (err) {
      throwIfAborted(signal);
      throw err;
    }
    throwIfAborted(signal);
    const active = computeActive(extraction, config);

    const attempts: Attempt[] = [];
    let correction: string | undefined;
    for (let attempt = 0; attempt < 2; attempt++) {
      const prompt = buildPrompt(extraction, params, config, active, correction);
      let raw: string;
      try {
        const res = await complete({
          messages: [{ role: "user", content: prompt.user }],
          systemPrompt: prompt.system,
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
      const validation = validateOutput(raw, extraction, prompt.required);
      attempts.push({ prompt, rawOutput: raw, validation });
      if (validation.ok) {
        if (validation.strippedFences || validation.convertedFences || validation.repairedPlaceholders) {
          logger.warn(
            `code-guard: cleaned model output (stripped ${validation.strippedFences} fence(s), converted ${validation.convertedFences}, repaired ${validation.repairedPlaceholders} placeholder(s))`,
          );
        }
        let rehydration: RehydrationResult;
        try {
          rehydration = await rehydrate(validation.text, extraction, prompt.required, config);
        } catch (err) {
          throwIfAborted(signal);
          throw err;
        }
        throwIfAborted(signal);
        return { text: rehydration.text, extraction, active: prompt.required, attempts, rehydration };
      }
      correction = correctionNote(validation.violations);
      logger.warn(`code-guard: summary rejected on attempt ${attempt + 1}: ${validation.violations.map((v) => v.code).join(",")}`);
    }
    const last = attempts[attempts.length - 1] as Attempt;
    const why = last.validation.violations.map((v) => v.code).join(",");
    logger.warn(`code-guard: giving up after retry (${why}); host will fall back to the built-in summarizer`);
    throw new CodeGuardError(`summary failed validation after retry: ${why}`, "validation");
  }
}

export interface CompactionProviderLike {
  id: string;
  label: string;
  summarize(params: SummarizeParams): Promise<string>;
}

export function createProvider(deps: ProviderDeps & { id?: string }): CompactionProviderLike & { core: CodeGuardCore } {
  const core = new CodeGuardCore(deps);
  return {
    id: deps.id ?? "code-guard",
    label: "Code Guard (fence-safe compaction)",
    core,
    async summarize(params) {
      return (await core.run(params)).text;
    },
  };
}
