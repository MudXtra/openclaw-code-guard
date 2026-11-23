import { computeActive } from "./active.ts";
import { extractAll, type ExtractionResult } from "./extract.ts";
import { rehydrate, type RehydrationResult } from "./rehydrate.ts";
import { sweepRoot } from "./gc.ts";
import { summarizeExtractively } from "./extractive.ts";
import { placeholderRegex } from "./placeholder.ts";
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

const lastSweep = new Map<string, number>();
const SWEEP_EVERY_MS = 3_600_000;

export class CodeGuardCore {
  private readonly deps: ProviderDeps;
  constructor(deps: ProviderDeps) {
    this.deps = deps;
  }

  /** Retention on each compaction, at most hourly per root. Never awaited, never throws, never blocks compaction. */
  private sweepInBackground(root: string): void {
    const { config, logger } = this.deps;
    if (config.retentionDays === 0 && config.maxRootMb === 0) return;
    const now = Date.now();
    if (now - (lastSweep.get(root) ?? 0) < SWEEP_EVERY_MS) return;
    lastSweep.set(root, now);
    void sweepRoot(root, {
      maxAgeDays: config.retentionDays,
      maxBytes: config.maxRootMb * 1_048_576,
      pressureAgeDays: config.pressureDays,
      graceHours: 24,
      apply: true,
    }).then(
      (r) => {
        if (r.removed.length) logger.info(`code-guard: retention removed ${r.removed.length} artifact(s), ${r.removedBytes} bytes under ${root}`);
      },
      (e) => logger.warn(`code-guard: retention sweep failed: ${String((e as Error)?.message ?? e)}`),
    );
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
    this.sweepInBackground(extraction.root);
    const active = computeActive(extraction, config);

    const attempts: Attempt[] = [];
    let correction: string | undefined;

    if (config.mode === "extractive") {
      // Visible placeholders and the required (active) set, computed exactly as the model path does.
      const probe = buildPrompt(extraction, params, config, active);
      const firstString = new Map<string, string>();
      const re = placeholderRegex();
      let m: RegExpExecArray | null;
      const all = [extraction.previousSummary ?? "", ...extraction.messages.map((x) => JSON.stringify(x.content ?? ""))].join("\n");
      while ((m = re.exec(all))) if (!firstString.has(m[1] as string)) firstString.set(m[1] as string, m[0]);
      const req = new Set([...probe.required].filter((s) => firstString.has(s)));
      const sum = summarizeExtractively(extraction, params, config, req, firstString);
      const validation = validateOutput(sum.text, extraction, req);
      attempts.push({ prompt: probe, rawOutput: sum.text, validation });
      if (!validation.ok) {
        const why = validation.violations.map((v) => v.code).join(",");
        logger.warn(`code-guard: extractive summary failed validation (${why}); host will fall back`);
        throw new CodeGuardError(`extractive summary failed validation: ${why}`, "validation");
      }
      const rehydration = await rehydrate(validation.text, extraction, req, config);
      throwIfAborted(signal);
      return { text: rehydration.text, extraction, active: req, attempts, rehydration };
    }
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
