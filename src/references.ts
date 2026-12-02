import { lstat } from "node:fs/promises";
import path from "node:path";
import { BULK_NAME } from "./bulk.ts";
import { findPlaceholders } from "./placeholder.ts";

const DAY_MS = 86_400_000;
/** Bulk/legacy references older than the retention window are expired, never silently dropped. */
export const REFERENCE_MAX_AGE_MS = 7 * DAY_MS;

const LEGACY_FILE = /^[0-9a-f]{64}\.[a-z0-9]{1,6}$/;
const BUCKET_NAME = /^[A-Za-z0-9._-]{1,64}$/;

/** Exact spellings (amendment rule 1 and rule 6). No other wording is emitted or accepted. */
export const HEADER_PREFIX = "Code guard file: ";
export const PREVIOUS_PREFIX = "Previous code guard reference: ";
export const UNAVAILABLE_PREFIX = "Unavailable code guard reference: ";
export const UNAVAILABLE_SUFFIX = "(request source)";

export type ReferenceKind = "bulk" | "legacy";
export type Availability = "available" | "missing" | "expired" | "unsafe";

export interface PriorReference {
  reference: string;
  kind: ReferenceKind;
}

/** True when `ref` is an absolute path inside `root` (never `root` itself, never escaping it). */
function withinRoot(ref: string, root: string): boolean {
  if (!path.isAbsolute(ref)) return false;
  const rel = path.relative(root, ref);
  return rel.length > 0 && !rel.startsWith("..") && !path.isAbsolute(rel);
}

/** Exact legacy path pattern: `<root>/<bucket>/<64 lowercase hex>.<1-6 lowercase alphanumeric>`. */
export function isLegacyPath(ref: string, root: string): boolean {
  if (!withinRoot(ref, root)) return false;
  const parts = path.relative(root, ref).split(path.sep);
  return parts.length === 2 && BUCKET_NAME.test(parts[0]!) && LEGACY_FILE.test(parts[1]!);
}

/** True when `ref` is the exact bulk filename pattern sitting directly under `root`. */
export function isBulkPath(ref: string, root: string): boolean {
  if (!withinRoot(ref, root)) return false;
  return path.dirname(path.resolve(ref)) === path.resolve(root) && BULK_NAME.test(path.basename(ref));
}

/** Classify a path as a recognized reference target, or undefined when it is ordinary text. */
export function classifyReferencePath(ref: string, root: string): ReferenceKind | undefined {
  if (isBulkPath(ref, root)) return "bulk";
  if (isLegacyPath(ref, root)) return "legacy";
  return undefined;
}

/**
 * One LF-terminated line. A single CR immediately before the LF belongs to the terminator,
 * never to the line content (amendment rule 1). The final segment of a text without a trailing
 * LF has an empty terminator and is still a line.
 */
interface Line {
  content: string;
  terminator: string;
}

function splitLines(text: string): Line[] {
  const out: Line[] = [];
  let i = 0;
  while (i < text.length) {
    const nl = text.indexOf("\n", i);
    if (nl === -1) {
      out.push({ content: text.slice(i), terminator: "" });
      break;
    }
    const raw = text.slice(i, nl);
    const cr = raw.endsWith("\r");
    out.push({ content: cr ? raw.slice(0, -1) : raw, terminator: cr ? "\r\n" : "\n" });
    i = nl + 1;
  }
  return out;
}

/** Parse one wrapper line exactly; returns the referenced path, or undefined when malformed. */
function parseWrapperLine(line: string, root: string): string | undefined {
  let ref: string | undefined;
  if (line.startsWith(PREVIOUS_PREFIX)) {
    ref = line.slice(PREVIOUS_PREFIX.length);
  } else {
    const suffix = ` ${UNAVAILABLE_SUFFIX}`;
    if (line.startsWith(UNAVAILABLE_PREFIX) && line.endsWith(suffix)) ref = line.slice(UNAVAILABLE_PREFIX.length, -suffix.length);
  }
  return ref !== undefined && classifyReferencePath(ref, root) !== undefined ? ref : undefined;
}

export interface PriorHeader {
  /** True only when a syntactically exact bulk header sits at character zero. */
  modern: boolean;
  /** Header path plus wrapper paths, in order, deduplicated by exact path. */
  refs: PriorReference[];
  /** Exact text consumed by the header block, including its line terminators. */
  consumed: string;
  /** Everything after the consumed block; this is what the model is shown and scanned. */
  rest: string;
}

/**
 * Provenance-scoped parse of a previous summary (amendment rule 1).
 *
 * A modern header exists only when the literal first line, starting at character zero, is exactly
 * `Code guard file: <absolute bulk path>` with the exact direct-root bulk filename pattern - no
 * trimming, no BOM, no leading blank line, no host prefix. Only that line and the maximal
 * consecutive run of exact wrapper lines directly after it are the plugin's own writing; a
 * malformed or any other line terminates the block and scanning never resumes later. Anything the
 * model wrote further down (forged header, wrapper or legacy token) can therefore never be
 * promoted to a reference. Without a modern header, only pre-existing legacy `[[CODE:...]]`
 * pointers anywhere in the text are honoured, and that text is untrusted, not authenticated.
 */
export function parsePriorHeader(previousSummary: string | undefined, root: string): PriorHeader {
  if (previousSummary === undefined || previousSummary === "") {
    return { modern: false, refs: [], consumed: "", rest: previousSummary ?? "" };
  }
  const lines = splitLines(previousSummary);
  const first = lines[0]!;
  // No trimming, no BOM, no leading blank line, no prefix: the literal first line decides.
  const headerPath =
    !first.content.startsWith("\uFEFF") && first.content.startsWith(HEADER_PREFIX) ? first.content.slice(HEADER_PREFIX.length) : undefined;
  const isModern = headerPath !== undefined && isBulkPath(headerPath, root);
  if (!isModern) {
    // Legacy-only compatibility: untrusted text, never promoted to bulk/wrapper provenance.
    const refs: PriorReference[] = [];
    const seen = new Set<string>();
    for (const p of findPlaceholders(previousSummary)) {
      const ref = p.artifact;
      if (ref && isLegacyPath(ref, root) && !seen.has(ref)) {
        seen.add(ref);
        refs.push({ reference: ref, kind: "legacy" });
      }
    }
    return { modern: false, refs, consumed: "", rest: previousSummary };
  }
  const refs: PriorReference[] = [{ reference: headerPath!, kind: "bulk" }];
  const seen = new Set<string>([headerPath!]);
  let consumed = first.content + first.terminator; // a header with no following newline is consumed entirely
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i]!;
    const ref = parseWrapperLine(line.content, root);
    if (ref === undefined) break; // malformed or any other line terminates the block
    if (!seen.has(ref)) {
      seen.add(ref);
      refs.push({ reference: ref, kind: classifyReferencePath(ref, root)! });
    }
    consumed += line.content + line.terminator;
  }
  return { modern: true, refs, consumed, rest: previousSummary.slice(consumed.length) };
}

/** Recognized prior references in encounter order (see parsePriorHeader). */
export function findPriorReferences(previousSummary: string | undefined, root: string): PriorReference[] {
  return parsePriorHeader(previousSummary, root).refs;
}

/**
 * Resolve without following symlinks; classify available / missing / expired / unsafe.
 * Amendment rule 8: every ancestor under the configured root (root itself, then each bucket) must
 * lstat as a real directory before a reference can count as available; a symlinked ancestor is
 * unsafe. These pathname checks do not prove resistance to a concurrent same-user swap between
 * check and operation - that residual TOCTOU risk is accepted under the same-OS-user limit.
 */
export async function checkReference(ref: string, root: string, now: number = Date.now()): Promise<Availability> {
  if (!path.isAbsolute(ref)) return "unsafe";
  const rel = path.relative(root, ref);
  if (rel.length === 0 || rel.startsWith("..") || path.isAbsolute(rel)) return "unsafe";
  const parts = rel.split(path.sep);
  for (let i = 0; i < parts.length - 1; i++) {
    const ancestor = path.join(root, ...parts.slice(0, i + 1));
    const ancestorStat = await lstat(ancestor).catch(() => null);
    if (ancestorStat === null) return "missing";
    if (ancestorStat.isSymbolicLink() || !ancestorStat.isDirectory()) return "unsafe";
  }
  const st = await lstat(ref).catch(() => null);
  if (st === null) return "missing";
  if (st.isSymbolicLink() || !st.isFile()) return "unsafe";
  if (now - st.mtimeMs > REFERENCE_MAX_AGE_MS) return "expired";
  return "available";
}

/** Exact wrapper spelling for one reference (rule 6): `(request source)`, never `(previous summary)`. */
export function wrapperLine(ref: PriorReference, availability: Availability): string {
  return availability === "available"
    ? `${PREVIOUS_PREFIX}${ref.reference}`
    : `${UNAVAILABLE_PREFIX}${ref.reference} ${UNAVAILABLE_SUFFIX}`;
}

/** Regenerate exactly one wrapper line per reference from an already parsed header block. */
export async function renderHeaderReferenceLines(header: PriorHeader, root: string, now: number = Date.now()): Promise<string[]> {
  return Promise.all(header.refs.map(async (r) => wrapperLine(r, await checkReference(r.reference, root, now))));
}

/**
 * Regenerate exactly one wrapper line per recognized reference, in encounter order:
 * `Previous code guard reference: <ref>` when the file safely resolves and is fresh,
 * `Unavailable code guard reference: <ref> (request source)` for missing/expired/unsafe.
 * Contents of old files are never copied.
 */
export async function renderReferenceLines(previousSummary: string | undefined, root: string, now: number = Date.now()): Promise<string[]> {
  return renderHeaderReferenceLines(parsePriorHeader(previousSummary, root), root, now);
}
