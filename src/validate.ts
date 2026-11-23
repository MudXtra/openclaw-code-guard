import { bodyOf, parseFences } from "./fences.ts";
import type { ExtractionResult } from "./extract.ts";
import { findOpeners, findPlaceholders, formatPlaceholder } from "./placeholder.ts";
import { sha256Hex } from "./artifacts.ts";

export type ViolationCode =
  | "empty"
  | "unbalanced-fence"
  | "malformed-placeholder"
  | "unknown-placeholder"
  | "missing-active"
  | "internal";

export interface Violation {
  code: ViolationCode;
  detail: string;
}

export interface ValidationOutcome {
  ok: boolean;
  /** Cleaned text (only meaningful when ok). */
  text: string;
  violations: Violation[];
  /** Fences that byte-matched an artifact and were converted to placeholders. */
  convertedFences: number;
  /** Fences that did not match any artifact and were removed. */
  strippedFences: number;
  /** Placeholders whose fields were rewritten to the canonical string. */
  repairedPlaceholders: number;
}

export const REMOVED_NOTE = "[unverified code block removed]";

export function defaultPlaceholder(ex: ExtractionResult, sha8: string): string | undefined {
  const meta = ex.registry.get(sha8);
  if (!meta) return undefined;
  for (const c of ex.canonical) if (c.startsWith(`[[CODE:${sha8} `)) return c;
  return formatPlaceholder({ sha8, lang: meta.lang, lines: meta.lines, ...(meta.src ? { src: meta.src } : {}) });
}

export function validateOutput(raw: string, ex: ExtractionResult, required: Set<string>): ValidationOutcome {
  const out: ValidationOutcome = { ok: false, text: "", violations: [], convertedFences: 0, strippedFences: 0, repairedPlaceholders: 0 };
  let text = raw.replace(/\s+$/, "");
  if (!text.trim()) {
    out.violations.push({ code: "empty", detail: "the summary was empty" });
    return out;
  }

  // 1. balance (on the model's own output, before any surgery)
  const spans = parseFences(text);
  const open = spans.filter((s) => !s.closed);
  if (open.length) {
    out.violations.push({
      code: "unbalanced-fence",
      detail: `${open.length} code fence(s) were opened but never closed; do not emit any code fences at all`,
    });
    return out;
  }

  // 2. fences the model emitted anyway: byte-match an artifact -> placeholder, else remove
  for (let i = spans.length - 1; i >= 0; i--) {
    const s = spans[i]!;
    const body = bodyOf(text, s);
    const sha = sha256Hex(body);
    const meta = ex.registry.get(sha.slice(0, 8));
    let repl: string;
    if (meta && meta.sha256 === sha) {
      repl = defaultPlaceholder(ex, meta.sha8) as string;
      out.convertedFences++;
    } else {
      repl = REMOVED_NOTE;
      out.strippedFences++;
    }
    text = text.slice(0, s.start) + repl + text.slice(s.end);
  }

  // 3. placeholders
  const re = findPlaceholders(text);
  const covered = new Set<number>(re.map((p) => p.index));
  for (const i of findOpeners(text)) {
    if (!covered.has(i)) {
      out.violations.push({ code: "malformed-placeholder", detail: `malformed placeholder near: ${JSON.stringify(text.slice(i, i + 60))}` });
    }
  }
  let rebuilt = "";
  let last = 0;
  for (const p of re) {
    const meta = ex.registry.get(p.sha8);
    if (!meta) {
      out.violations.push({ code: "unknown-placeholder", detail: `placeholder ${p.sha8} does not refer to any code block in the input` });
      continue;
    }
    let use = p.raw;
    if (!ex.canonical.has(p.raw)) {
      use = defaultPlaceholder(ex, p.sha8) as string;
      out.repairedPlaceholders++;
    }
    rebuilt += text.slice(last, p.index) + use;
    last = p.index + p.raw.length;
  }
  text = rebuilt + text.slice(last);

  // 4. active placeholders must survive
  for (const sha8 of required) {
    if (!text.includes(`[[CODE:${sha8} `)) {
      out.violations.push({ code: "missing-active", detail: `required placeholder ${defaultPlaceholder(ex, sha8)} is missing` });
    }
  }

  // 5. post-condition: nothing fence-like remains
  if (parseFences(text).length) out.violations.push({ code: "internal", detail: "fences remained after cleaning" });

  out.text = text;
  out.ok = out.violations.length === 0;
  return out;
}

export function correctionNote(violations: Violation[]): string {
  return violations
    .slice(0, 6)
    .map((v) => `- ${v.detail}`)
    .join("\n");
}
