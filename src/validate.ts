/**
 * Option-2 output validation: the bulk file holds the code, so the model output is only accepted
 * when it is non-empty and contains no fenced code. Fenced or paraphrased code in the output is a
 * failure (the code lives in the bulk file); there is no repair and no retry.
 */

export type OutputRejection = "empty" | "fenced-code";

export interface OutputValidation {
  ok: boolean;
  reason?: OutputRejection;
}

const FENCE_LINE = /^[ \t]*(```|~~~)/m;

export function validateModelOutput(raw: string): OutputValidation {
  if (raw.trim().length === 0) return { ok: false, reason: "empty" };
  if (FENCE_LINE.test(raw)) return { ok: false, reason: "fenced-code" };
  return { ok: true };
}
