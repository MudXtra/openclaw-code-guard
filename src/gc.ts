import { lstat, readdir, rmdir, unlink } from "node:fs/promises";
import path from "node:path";

export const ARTIFACT_NAME = /^[0-9a-f]{64}\.[a-z0-9]{1,6}$/;
const TMP_NAME = /^[0-9a-f]{64}\.[a-z0-9]{1,6}\.[0-9a-f]{12}\.tmp$/;

export interface GcOptions {
  /** Delete artifacts whose mtime is older than this many days (mtime is refreshed whenever an artifact is reused). 0 = off. */
  maxAgeDays: number;
  /** Per-root size cap in bytes; oldest (by mtime) go first. 0 = off. */
  maxBytes: number;
  /** When over maxBytes, only artifacts unused for at least this many days may be evicted (0 = just the grace window). */
  pressureAgeDays?: number;
  /** Never delete anything newer than this many hours, whatever the caps say. */
  graceHours: number;
  apply: boolean;
  now?: number;
}

export interface GcFile {
  file: string;
  bytes: number;
  mtimeMs: number;
  reason?: "age" | "size" | "stale-tmp";
}

export interface GcReport {
  root: string;
  scanned: number;
  bytes: number;
  removed: GcFile[];
  removedBytes: number;
  keptBytes: number;
  emptyBucketsRemoved: number;
  applied: boolean;
}

/**
 * Sweep ONE artifact root (`<root>/<bucket>/<sha256>.<ext>`). Only exact artifact names in direct bucket
 * directories are considered; symlinks and anything else are never touched or followed.
 */
export async function sweepRoot(root: string, opt: GcOptions): Promise<GcReport> {
  const now = opt.now ?? Date.now();
  const files: GcFile[] = [];
  const buckets: string[] = [];
  let top: string[] = [];
  try {
    top = await readdir(root);
  } catch {
    /* missing root: nothing to do */
  }
  for (const b of top) {
    const dir = path.join(root, b);
    const st = await lstat(dir).catch(() => undefined);
    if (!st || !st.isDirectory() || st.isSymbolicLink()) continue;
    buckets.push(dir);
    for (const name of await readdir(dir)) {
      const isTmp = TMP_NAME.test(name);
      if (!ARTIFACT_NAME.test(name) && !isTmp) continue;
      const file = path.join(dir, name);
      const fst = await lstat(file).catch(() => undefined);
      if (!fst || !fst.isFile()) continue;
      files.push({ file, bytes: fst.size, mtimeMs: fst.mtimeMs, ...(isTmp ? { reason: "stale-tmp" as const } : {}) });
    }
  }
  const grace = opt.graceHours * 3_600_000;
  const old = (f: GcFile) => now - f.mtimeMs > grace;
  const doomed = new Map<string, GcFile>();
  for (const f of files) {
    if (f.reason === "stale-tmp" && now - f.mtimeMs > 86_400_000) doomed.set(f.file, f);
    else if (f.reason === "stale-tmp") continue;
    else if (opt.maxAgeDays > 0 && now - f.mtimeMs > opt.maxAgeDays * 86_400_000 && old(f)) doomed.set(f.file, { ...f, reason: "age" });
  }
  const live = files.filter((f) => f.reason !== "stale-tmp" && !doomed.has(f.file));
  let total = live.reduce((a, f) => a + f.bytes, 0);
  if (opt.maxBytes > 0 && total > opt.maxBytes) {
    for (const f of [...live].sort((a, b) => a.mtimeMs - b.mtimeMs || a.file.localeCompare(b.file))) {
      if (total <= opt.maxBytes) break;
      if (!old(f) || now - f.mtimeMs < (opt.pressureAgeDays ?? 0) * 86_400_000) continue;
      doomed.set(f.file, { ...f, reason: "size" });
      total -= f.bytes;
    }
  }
  const removed = [...doomed.values()];
  let emptyBucketsRemoved = 0;
  if (opt.apply) {
    for (const f of removed) await unlink(f.file).catch(() => {});
    for (const dir of buckets) {
      if ((await readdir(dir).catch(() => ["x"])).length === 0 && (await rmdir(dir).then(() => true, () => false))) emptyBucketsRemoved++;
    }
  }
  const removedBytes = removed.reduce((a, f) => a + f.bytes, 0);
  const bytes = files.reduce((a, f) => a + f.bytes, 0);
  return { root, scanned: files.length, bytes, removed, removedBytes, keptBytes: bytes - removedBytes, emptyBucketsRemoved, applied: opt.apply };
}
