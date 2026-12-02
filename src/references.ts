import { lstat } from "node:fs/promises";
import path from "node:path";
import { BULK_NAME } from "./bulk.ts";
import { findPlaceholders } from "./placeholder.ts";

const DAY_MS = 86_400_000;
/** Bulk/legacy references older than the retention window are expired, never silently dropped. */
export const REFERENCE_MAX_AGE_MS = 7 * DAY_MS;

const LEGACY_FILE = /^[0-9a-f]{64}\.[a-z0-9]{1,6}$/;
const BUCKET_NAME = /^[A-Za-z0-9._-]{1,64}$/;

const CODE_FILE_LINE = /^Code guard file: (.+)$/gm;
const PREV_REF_LINE = /^Previous code guard reference: (.+)$/gm;
const UNAVAIL_REF_LINE = /^Unavailable code guard reference: (.+?)(?: \([^)]*\))?$/gm;

export type ReferenceKind = "bulk" | "legacy";
export type Availability = "available" | "missing" | "expired" | "unsafe";

export interface PriorReference {
  reference: string;
  kind: ReferenceKind;
}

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

/** True when `basename` is the exact bulk filename pattern and the path sits directly under `root`. */
function isBulkPath(ref: string, root: string): boolean {
  if (!withinRoot(ref, root)) return false;
  return path.dirname(path.resolve(ref)) === path.resolve(root) && BULK_NAME.test(path.basename(ref));
}

/**
 * Recognized prior references found in a previous summary, in encounter order, deduplicated by
 * exact reference:
 *  - whole `Code guard file: <absolute path>` lines and `Previous/Unavailable code guard
 *    reference: <reference>` wrapper lines whose path is an exact bulk path;
 *  - legacy `[[CODE:...]]` pointers via the existing placeholder parser, with exact legacy paths.
 * Malformed/lookalike references are ordinary text and are not collected.
 */
export function findPriorReferences(previousSummary: string | undefined, root: string): PriorReference[] {
  if (!previousSummary) return [];
  const found: { offset: number; reference: string; kind: ReferenceKind }[] = [];
  for (const m of previousSummary.matchAll(CODE_FILE_LINE)) {
    const p = m[1]!.trim();
    if (isBulkPath(p, root)) found.push({ offset: m.index, reference: p, kind: "bulk" });
  }
  for (const re of [PREV_REF_LINE, UNAVAIL_REF_LINE]) {
    for (const m of previousSummary.matchAll(re)) {
      const p = m[1]!.trim();
      if (isBulkPath(p, root)) found.push({ offset: m.index, reference: p, kind: "bulk" });
      else if (isLegacyPath(p, root)) found.push({ offset: m.index, reference: p, kind: "legacy" });
    }
  }
  for (const p of findPlaceholders(previousSummary)) {
    if (p.artifact && isLegacyPath(p.artifact, root)) found.push({ offset: p.index, reference: p.artifact, kind: "legacy" });
  }
  found.sort((a, b) => a.offset - b.offset);
  const seen = new Set<string>();
  const out: PriorReference[] = [];
  for (const f of found) {
    if (seen.has(f.reference)) continue;
    seen.add(f.reference);
    out.push({ reference: f.reference, kind: f.kind });
  }
  return out;
}

/** Resolve without following symlinks; classify available / missing / expired / unsafe. */
export async function checkReference(ref: string, root: string, now: number = Date.now()): Promise<Availability> {
  if (!withinRoot(ref, root)) return "unsafe";
  let st;
  try {
    st = await lstat(ref);
  } catch {
    return "missing";
  }
  if (st.isSymbolicLink() || !st.isFile()) return "unsafe";
  if (now - st.mtimeMs > REFERENCE_MAX_AGE_MS) return "expired";
  return "available";
}

/**
 * Regenerate exactly one wrapper line per recognized reference, in encounter order:
 * `Previous code guard reference: <ref>` when the file safely resolves and is fresh,
 * `Unavailable code guard reference: <ref> (previous summary)` for missing/expired/unsafe.
 * Contents of old files are never copied.
 */
export async function renderReferenceLines(previousSummary: string | undefined, root: string, now: number = Date.now()): Promise<string[]> {
  const refs = findPriorReferences(previousSummary, root);
  return Promise.all(
    refs.map(async (r) => {
      const a = await checkReference(r.reference, root, now);
      return a === "available"
        ? `Previous code guard reference: ${r.reference}`
        : `Unavailable code guard reference: ${r.reference} (previous summary)`;
    }),
  );
}
