import { readFileSync } from "node:fs";
import path from "node:path";
import { sha256Hex } from "../../src/artifacts.ts";
import type { DetailedResult } from "../../src/provider.ts";
import { bodyOf, longestFenceRun, parseFences } from "../../src/fences.ts";
import { PLACEHOLDER_OPEN } from "../../src/placeholder.ts";

export interface RunMetrics {
  fencesBalanced: boolean;
  artifactCount: number;
  artifactRoundTripOk: number;
  /** fences in the final output whose body bytes do not equal any artifact */
  unmatchedOutputBlocks: number;
  outputBlocks: number;
  inlinedExpected: number;
  inlinedCorrect: number;
  fenceLengthValid: boolean;
  parserRoundTrip: boolean;
  leftoverBarePlaceholders: number;
}

export function measureRun(d: DetailedResult, maxInlineLines: number): RunMetrics {
  const ex = d.extraction;
  const final = d.text;
  const spans = parseFences(final);
  const artifactShas = new Map<string, string>(); // sha256 -> file path
  let ok = 0;
  for (const meta of ex.registry.values()) {
    artifactShas.set(meta.sha256, meta.path);
    try {
      const bytes = readFileSync(meta.path);
      const base = path.basename(meta.path);
      if (sha256Hex(bytes) === meta.sha256 && base === `${meta.sha256}.${meta.ext}` && Buffer.byteLength(bytes.toString("utf8")) === meta.bytes) ok++;
    } catch {
      /* counted as failure */
    }
  }
  let unmatched = 0;
  let fenceLenValid = true;
  const bodies: string[] = [];
  for (const s of spans) {
    const body = bodyOf(final, s);
    bodies.push(body);
    if (!artifactShas.has(sha256Hex(body))) unmatched++;
    if (s.fenceLen < Math.max(3, longestFenceRun(body) + 1)) fenceLenValid = false;
  }
  // every inlined block must appear as a fence whose body bytes equal the artifact bytes
  let inlinedCorrect = 0;
  for (const i of d.rehydration.inlined) {
    const file = artifactShas.get(i.sha256);
    if (!file) continue;
    const art = readFileSync(file, "utf8");
    if (bodies.includes(art)) inlinedCorrect++;
  }
  // inlined fences re-parse with exactly the expected count of closed fences
  const parserRoundTrip = spans.length >= d.rehydration.inlined.length && spans.every((s) => s.closed);
  // any remaining bare (short) placeholder without artifact path in the stored summary?
  let bare = 0;
  let i = final.indexOf(PLACEHOLDER_OPEN);
  while (i !== -1) {
    const end = final.indexOf("]]", i);
    const ph = final.slice(i, end + 2);
    if (!ph.includes(" artifact=")) bare++;
    i = final.indexOf(PLACEHOLDER_OPEN, i + 1);
  }
  return {
    fencesBalanced: spans.every((s) => s.closed),
    artifactCount: ex.registry.size,
    artifactRoundTripOk: ok,
    unmatchedOutputBlocks: unmatched,
    outputBlocks: spans.length,
    inlinedExpected: d.rehydration.inlined.length,
    inlinedCorrect,
    fenceLengthValid: fenceLenValid,
    parserRoundTrip,
    leftoverBarePlaceholders: bare,
  };
}

/** Collect every text string the extractor will visit in a message list (for reconstruction checks). */
export function collectStrings(messages: unknown[]): string[] {
  const out: string[] = [];
  const walk = (content: unknown) => {
    if (typeof content === "string") out.push(content);
    else if (Array.isArray(content)) {
      for (const b of content) {
        if (!b || typeof b !== "object") continue;
        const blk = b as Record<string, unknown>;
        if (blk["type"] === "text" && typeof blk["text"] === "string") out.push(blk["text"] as string);
        else if (blk["type"] !== "toolCall" && blk["type"] !== "thinking" && (typeof blk["content"] === "string" || Array.isArray(blk["content"]))) walk(blk["content"]);
      }
    }
  };
  for (const m of messages) if (m && typeof m === "object") walk((m as Record<string, unknown>)["content"]);
  return out;
}
