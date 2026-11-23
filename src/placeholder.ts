/**
 * Placeholder grammar:
 *
 *   [[CODE:<sha8> lang=<lang> lines=<n> src=<path|->]]            (what the summarizer sees)
 *   [[CODE:<sha8> lang=.. lines=.. src=.. sha256=<64hex> artifact=<path>]]   (pointer form, stored in the final summary)
 *
 * Field values never contain whitespace or "]" (paths are percent-encoded).
 */

export interface PlaceholderFields {
  sha8: string;
  lang: string;
  lines: number;
  src?: string;
  sha256?: string;
  artifact?: string;
}

export const PLACEHOLDER_OPEN = "[[CODE:";
/** Zero-width space inserted into look-alike text so it can never be mistaken for a placeholder. */
export const LOOKALIKE_BREAK = "​";

const FIELD = "[a-z0-9]+=[^\\s\\]]*";
export const PLACEHOLDER_SOURCE = `\\[\\[CODE:([0-9a-f]{8})((?: ${FIELD})*)\\]\\]`;

export function placeholderRegex(): RegExp {
  return new RegExp(PLACEHOLDER_SOURCE, "g");
}

const SAFE = /[A-Za-z0-9._\-/~@+,:=]/;

export function encodeValue(value: string): string {
  let out = "";
  for (const ch of value) {
    if (ch.length === 1 && SAFE.test(ch)) out += ch;
    else for (const b of Buffer.from(ch, "utf8")) out += "%" + b.toString(16).toUpperCase().padStart(2, "0");
  }
  return out;
}

export function decodeValue(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

export function formatPlaceholder(f: PlaceholderFields): string {
  let s = `${PLACEHOLDER_OPEN}${f.sha8} lang=${f.lang} lines=${f.lines} src=${f.src ? encodeValue(f.src) : "-"}`;
  if (f.sha256) s += ` sha256=${f.sha256}`;
  if (f.artifact) s += ` artifact=${encodeValue(f.artifact)}`;
  return s + "]]";
}

export interface ParsedPlaceholder extends PlaceholderFields {
  raw: string;
  index: number;
}

export function parsePlaceholderMatch(m: RegExpExecArray): ParsedPlaceholder | null {
  const fields: Record<string, string> = {};
  for (const part of (m[2] ?? "").trim().split(" ")) {
    if (!part) continue;
    const eq = part.indexOf("=");
    fields[part.slice(0, eq)] = part.slice(eq + 1);
  }
  const lines = Number(fields["lines"]);
  if (!fields["lang"] || !Number.isInteger(lines) || lines < 0) return null;
  const p: ParsedPlaceholder = {
    raw: m[0],
    index: m.index,
    sha8: m[1] as string,
    lang: fields["lang"],
    lines,
  };
  if (fields["src"] && fields["src"] !== "-") p.src = decodeValue(fields["src"]);
  if (fields["sha256"]) p.sha256 = fields["sha256"];
  if (fields["artifact"]) p.artifact = decodeValue(fields["artifact"]);
  return p;
}

export function findPlaceholders(text: string): ParsedPlaceholder[] {
  const re = placeholderRegex();
  const out: ParsedPlaceholder[] = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    const p = parsePlaceholderMatch(m);
    if (p) out.push(p);
  }
  return out;
}

/** Offsets of every "[[CODE:" opener, whether or not it forms a valid placeholder. */
export function findOpeners(text: string): number[] {
  const out: number[] = [];
  let i = text.indexOf(PLACEHOLDER_OPEN);
  while (i !== -1) {
    out.push(i);
    i = text.indexOf(PLACEHOLDER_OPEN, i + 1);
  }
  return out;
}

/** Break any "[[CODE:" that is NOT a recognised placeholder at that offset. */
export function neutralizeLookalikes(text: string, isKnown: (p: ParsedPlaceholder) => boolean): string {
  const re = placeholderRegex();
  const keep = new Set<number>();
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    const p = parsePlaceholderMatch(m);
    if (p && isKnown(p)) keep.add(p.index);
  }
  let out = "";
  let last = 0;
  for (const i of findOpeners(text)) {
    if (keep.has(i)) continue;
    out += text.slice(last, i) + "[[CODE" + LOOKALIKE_BREAK + ":";
    last = i + PLACEHOLDER_OPEN.length;
  }
  return out + text.slice(last);
}
