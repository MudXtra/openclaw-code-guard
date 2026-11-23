import { readVerifiedArtifact } from "./artifacts.ts";
import { longestFenceRun } from "./fences.ts";
import type { ArtifactMeta, ExtractionResult } from "./extract.ts";
import { encodeValue, findPlaceholders, formatPlaceholder, type ParsedPlaceholder } from "./placeholder.ts";
import type { GuardConfig } from "./types.ts";

export interface RehydrationResult {
  text: string;
  inlined: { sha8: string; sha256: string; lines: number }[];
  pointers: number;
  /** Active, small-enough blocks that were demoted to pointers to stay under maxSummaryChars. */
  demoted: { sha8: string; sha256: string; lines: number }[];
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

export function pointerFor(meta: ArtifactMeta, p: ParsedPlaceholder): string {
  return formatPlaceholder({
    sha8: meta.sha8,
    lang: meta.lang,
    lines: meta.lines,
    ...(p.src ? { src: p.src } : {}),
    sha256: meta.sha256,
    artifact: meta.path,
  });
}

interface Piece {
  /** literal text */
  lit?: string;
  ph?: ParsedPlaceholder;
  meta?: ArtifactMeta;
  /** whether this occurrence is (currently) rendered inline */
  inline?: boolean;
  body?: string;
}

/**
 * Replace every (canonical) placeholder in `text`:
 *  - active block with <= maxInlineLines lines  -> verbatim fenced block read back from the artifact (sha-verified);
 *  - everything else                              -> pointer form carrying sha256 + artifact path.
 * Inlined fences always start at column 0 on their own line so they re-parse as a fence. If the result would exceed
 * maxSummaryChars, the inlined blocks that cost the most are demoted to pointers until it fits (the host would otherwise
 * truncate the tail of an over-long provider summary, possibly mid-fence).
 */
export async function rehydrate(
  text: string,
  ex: ExtractionResult,
  active: Set<string>,
  cfg: Pick<GuardConfig, "maxInlineLines" | "maxSummaryChars">,
): Promise<RehydrationResult> {
  const pieces: Piece[] = [];
  let last = 0;
  const bodies = new Map<string, string>();
  for (const p of findPlaceholders(text)) {
    pieces.push({ lit: text.slice(last, p.index) });
    last = p.index + p.raw.length;
    const meta = ex.registry.get(p.sha8);
    if (!meta) {
      pieces.push({ lit: p.raw });
      continue;
    }
    const piece: Piece = { ph: p, meta };
    if (active.has(meta.sha8) && meta.lines <= cfg.maxInlineLines) {
      let body = bodies.get(meta.sha256);
      if (body === undefined) {
        body = await readVerifiedArtifact(meta.path, meta.sha256);
        bodies.set(meta.sha256, body);
      }
      piece.inline = true;
      piece.body = body;
    }
    pieces.push(piece);
  }
  pieces.push({ lit: text.slice(last) });

  const render = (): string => {
    let out = "";
    for (let i = 0; i < pieces.length; i++) {
      const pc = pieces[i] as Piece;
      if (pc.lit !== undefined) {
        out += pc.lit;
        continue;
      }
      const meta = pc.meta as ArtifactMeta;
      const p = pc.ph as ParsedPlaceholder;
      if (pc.inline) {
        const nl = out.lastIndexOf("\n");
        const prefix = out.slice(nl + 1);
        if (/^[ \t]{0,3}$/.test(prefix)) out = out.slice(0, nl + 1);
        else out += "\n";
        out += buildFence(pc.body as string, meta.lang, p.src);
        const next = pieces[i + 1]?.lit ?? "";
        const eolIdx = next.search(/[\r\n]/);
        const restOfLine = eolIdx === -1 ? next : next.slice(0, eolIdx);
        // when the rest of the line is only the following piece's own text we cannot know; a following
        // placeholder piece starts a new fence/pointer on the same line, so break the line then as well
        if (restOfLine.trim() !== "" || (eolIdx === -1 && pieces[i + 2] !== undefined && pieces[i + 2]!.lit === undefined)) out += "\n";
      } else {
        out += pointerFor(meta, p);
      }
    }
    return out;
  };

  let rendered = render();
  const demoted: RehydrationResult["demoted"] = [];
  if (cfg.maxSummaryChars > 0) {
    while (rendered.length > cfg.maxSummaryChars) {
      let worst = -1;
      let worstCost = -1;
      for (let i = 0; i < pieces.length; i++) {
        const pc = pieces[i] as Piece;
        if (!pc.inline) continue;
        const cost = (pc.body as string).length - pointerFor(pc.meta as ArtifactMeta, pc.ph as ParsedPlaceholder).length;
        if (cost > worstCost) {
          worstCost = cost;
          worst = i;
        }
      }
      if (worst === -1 || worstCost <= 0) break;
      const pc = pieces[worst] as Piece;
      pc.inline = false;
      demoted.push({ sha8: (pc.meta as ArtifactMeta).sha8, sha256: (pc.meta as ArtifactMeta).sha256, lines: (pc.meta as ArtifactMeta).lines });
      rendered = render();
    }
  }

  const inlined = pieces.filter((pc) => pc.inline).map((pc) => ({ sha8: (pc.meta as ArtifactMeta).sha8, sha256: (pc.meta as ArtifactMeta).sha256, lines: (pc.meta as ArtifactMeta).lines }));
  const pointers = pieces.filter((pc) => pc.ph && !pc.inline).length;
  return { text: rendered, inlined, pointers, demoted };
}
