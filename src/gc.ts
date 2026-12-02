import { lstat, readdir, unlink } from "node:fs/promises";
import path from "node:path";
import { BULK_NAME } from "./bulk.ts";

/** Exact legacy artifact name: `<64 lowercase hex>.<1-6 lowercase alphanumeric>`. */
export const LEGACY_FILE = /^[0-9a-f]{64}\.[a-z0-9]{1,6}$/;
const BUCKET_NAME = /^[A-Za-z0-9._-]{1,64}$/;

/** Retention is fixed at seven days (build contract); age must be STRICTLY greater. */
export const RETENTION_MAX_AGE_MS = 7 * 86_400_000;

export interface RetentionOptions {
  apply: boolean;
  /** Controlled clock (ms since epoch) for tests and previews. */
  now?: number;
  maxAgeMs?: number;
}

export interface RetentionRemoval {
  file: string;
  kind: "bulk" | "legacy";
  bytes: number;
}

export interface RetentionReport {
  root: string;
  now: number;
  applied: boolean;
  bulkScanned: number;
  legacyScanned: number;
  /** Files actually unlinked (apply) or that would be unlinked (dry run). */
  removals: RetentionRemoval[];
  removedBytes: number;
  /** Names at inspected levels that are neither recognized nor symlinks. */
  unknownFiles: number;
  /** Symlinks at inspected levels: left alone, counted separately, never followed. */
  symlinks: number;
  /** Uncertain or failed operations (skipped, not counted as removals). */
  errors: number;
}

async function tryRemove(file: string, kind: "bulk" | "legacy"): Promise<RetentionRemoval | "symlink" | undefined> {
  // Re-check type/identity immediately before unlink; symlinks are re-counted, never followed.
  const st = await lstat(file).catch(() => undefined);
  if (!st) return undefined;
  if (st.isSymbolicLink()) return "symlink";
  if (!st.isFile()) return undefined;
  const ok = await unlink(file).then(() => true, () => false);
  return ok ? { file, kind, bytes: st.size } : undefined;
}

/**
 * The `code-guard-retention` sweep. Recognized targets: regular bulk files directly under root
 * and regular legacy `<bucket>/<64hex>.<ext>` files inside one-level buckets. Age strictly
 * greater than 7x24h by mtime is removed (or listed, when apply=false). Symlinks and unknown
 * names are left alone and counted; directories are never deleted; there is no size-pressure
 * eviction and no content inspection.
 *
 * Rule 8 (same-user race limit): root and bucket entries are lstat-checked and the target
 * type/identity is rechecked immediately before each unlink. These pathname checks do NOT prove
 * resistance to an adversarial concurrent same-user directory swap between check and operation;
 * that residual TOCTOU risk is accepted under the already-stated same-OS-user limit and is not
 * presented as isolation.
 */
export async function sweepRetention(root: string, opts: RetentionOptions): Promise<RetentionReport> {
  const now = opts.now ?? Date.now();
  const maxAgeMs = opts.maxAgeMs ?? RETENTION_MAX_AGE_MS;
  const report: RetentionReport = {
    root,
    now,
    applied: opts.apply,
    bulkScanned: 0,
    legacyScanned: 0,
    removals: [],
    removedBytes: 0,
    unknownFiles: 0,
    symlinks: 0,
    errors: 0,
  };
  const rootSt = await lstat(root).catch(() => undefined);
  if (!rootSt) return report; // missing root: nothing to do
  if (rootSt.isSymbolicLink() || !rootSt.isDirectory()) {
    report.errors++; // never follow symlinks, including the root itself
    return report;
  }
  const entries = await readdir(root).catch((): string[] => {
    report.errors++;
    return [];
  });
  const take = async (file: string, kind: "bulk" | "legacy"): Promise<void> => {
    if (!opts.apply) {
      const st = await lstat(file).catch(() => undefined);
      if (st && st.isFile()) {
        report.removals.push({ file, kind, bytes: st.size });
        report.removedBytes += st.size;
      } else report.errors++;
      return;
    }
    const removal = await tryRemove(file, kind);
    if (removal === "symlink") {
      report.symlinks++; // raced into a symlink between listing and removal: leave it
    } else if (removal) {
      report.removals.push(removal);
      report.removedBytes += removal.bytes;
    } else report.errors++;
  };
  for (const name of entries) {
    const file = path.join(root, name);
    const st = await lstat(file).catch(() => undefined);
    if (!st) {
      report.errors++;
      continue;
    }
    if (st.isSymbolicLink()) {
      report.symlinks++;
      continue;
    }
    if (st.isDirectory()) {
      if (!BUCKET_NAME.test(name)) {
        report.unknownFiles++;
        continue;
      }
      const inner = await readdir(file).catch((): string[] => {
        report.errors++;
        return [];
      });
      for (const iname of inner) {
        const ifile = path.join(file, iname);
        const ist = await lstat(ifile).catch(() => undefined);
        if (!ist) {
          report.errors++;
          continue;
        }
        if (ist.isSymbolicLink()) {
          report.symlinks++;
          continue;
        }
        if (!ist.isFile() || !LEGACY_FILE.test(iname)) {
          report.unknownFiles++;
          continue;
        }
        report.legacyScanned++;
        if (now - ist.mtimeMs > maxAgeMs) await take(ifile, "legacy");
      }
      continue;
    }
    if (!BULK_NAME.test(name)) {
      report.unknownFiles++;
      continue;
    }
    report.bulkScanned++;
    if (now - st.mtimeMs > maxAgeMs) await take(file, "bulk");
  }
  return report;
}
