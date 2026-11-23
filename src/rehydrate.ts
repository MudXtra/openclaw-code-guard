import { readVerifiedArtifact } from "./artifacts.ts";
import { longestFenceRun } from "./fences.ts";
import type { ExtractionResult } from "./extract.ts";
import { encodeValue, findPlaceholders, formatPlaceholder } from "./placeholder.ts";
import type { GuardConfig } from "./types.ts";

export interface RehydrationResult {
  text: string;
  inlined: { sha8: string; sha256: string; lines: number }[];
  pointers: number;
}

/** Fence for `body`: backticks, length = (longest backtick/tilde run inside) + 1, min 3. */
export function buildFence(body: string, lang: string, src?: string): string {
  const len = Math.max(3, longestFenceRun(body) + 1);
  const fence = "`".repeat(len);
  const eol = body.includes("\r\n") && !/(^|[^\r])\n/.test(body) ? "\r\n" : "\n";
  const hasLang = Boolean(lang) && lang !== "text";
  const info = [hasLang ? lang : "", src ? `src=${encodeValue(src)}` : ""].filter(Boolean).join(" ");
  return fence + (info && !hasLang ? " " : "") + info + eol + (body === "" ? "" : body + eol) + fence;
}

/**
 * Replace every (canonical) placeholder in `text`:
 *  - active block with <= maxInlineLines lines  -> verbatim fenced block read back from the artifact (sha-verified);
 *  - everything else                              -> pointer form carrying sha256 + artifact path.
 * Inlined fences always start at column 0 on their own line so they re-parse as a fence.
 */
export async function rehydrate(
  text: string,
  ex: ExtractionResult,
  active: Set<string>,
  cfg: Pick<GuardConfig, "maxInlineLines">,
): Promise<RehydrationResult> {
  const res: RehydrationResult = { text: "", inlined: [], pointers: 0 };
  let out = "";
  let last = 0;
  for (const p of findPlaceholders(text)) {
    const meta = ex.registry.get(p.sha8);
    out += text.slice(last, p.index);
    last = p.index + p.raw.length;
    if (!meta) {
      out += p.raw;
      continue;
    }
    if (active.has(meta.sha8) && meta.lines <= cfg.maxInlineLines) {
      const body = await readVerifiedArtifact(meta.path, meta.sha256);
      const nl = out.lastIndexOf("\n");
      const prefix = out.slice(nl + 1);
      if (/^[ \t]{0,3}$/.test(prefix)) out = out.slice(0, nl + 1);
      else out += "\n";
      out += buildFence(body, meta.lang, p.src);
      const eolIdx = text.slice(last).search(/[\r\n]/);
      const restOfLine = eolIdx === -1 ? text.slice(last) : text.slice(last, last + eolIdx);
      if (restOfLine.trim() !== "") out += "\n";
      res.inlined.push({ sha8: meta.sha8, sha256: meta.sha256, lines: meta.lines });
    } else {
      out += formatPlaceholder({
        sha8: meta.sha8,
        lang: meta.lang,
        lines: meta.lines,
        ...(p.src ? { src: p.src } : {}),
        sha256: meta.sha256,
        artifact: meta.path,
      });
      res.pointers++;
    }
  }
  res.text = out + text.slice(last);
  return res;
}
