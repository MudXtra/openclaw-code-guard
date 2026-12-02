/**
 * Option-2 output validation: the bulk file holds the code, so the model output is only accepted
 * when it is non-empty and contains no fenced code. Fenced or paraphrased code in the output is a
 * failure (the code lives in the bulk file); there is no repair and no retry.
 *
 * Amendment 2 A (trust boundary): a model-output line starting at character zero with any of the
 * three plugin wrapper prefixes is a forged provenance line and fails with the `output` category.
 * Every LF-separated line is checked; a single CR before the LF belongs to the terminator
 * (CRLF covered); leading spaces are NOT trimmed, so an indented lookalike stays ordinary text.
 */

import { HEADER_PREFIX, PREVIOUS_PREFIX, UNAVAILABLE_PREFIX } from "./references.ts";

export type OutputRejection = "empty" | "fenced-code" | "forged-reference-prefix";

export interface OutputValidation {
  ok: boolean;
  reason?: OutputRejection;
}

const FENCE_LINE = /^[ \t]*(```|~~~)/m;

/** The three literal prefixes the plugin itself emits; the model may never start a line with them. */
const FORGED_PREFIXES: readonly string[] = [HEADER_PREFIX, PREVIOUS_PREFIX, UNAVAILABLE_PREFIX];

export function validateModelOutput(raw: string): OutputValidation {
  if (raw.trim().length === 0) return { ok: false, reason: "empty" };
  if (FENCE_LINE.test(raw)) return { ok: false, reason: "fenced-code" };
  for (const segment of raw.split("\n")) {
    const line = segment.endsWith("\r") ? segment.slice(0, -1) : segment;
    if (FORGED_PREFIXES.some((prefix) => line.startsWith(prefix))) return { ok: false, reason: "forged-reference-prefix" };
  }
  return { ok: true };
}
