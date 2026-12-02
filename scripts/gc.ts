// Artifact retention sweep (option 2: fixed 7-day retention). Dry-run unless --apply.
//   node scripts/gc.ts [--root DIR] [--max-age-ms N] [--apply]
// Without --root, sweeps every configured shared root discoverable from ~/.openclaw.
import { readdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { resolveRoot } from "../src/artifacts.ts";
import { RETENTION_MAX_AGE_MS, sweepRetention } from "../src/gc.ts";
import { DEFAULT_CONFIG } from "../src/types.ts";

const a = process.argv.slice(2);
const flag = (n: string) => a.includes(n);
const val = (n: string): string | undefined => (a.indexOf(n) >= 0 ? a[a.indexOf(n) + 1] : undefined);
const num = (n: string, d: number) => {
  const v = val(n);
  const x = v === undefined ? d : Number(v);
  if (!Number.isFinite(x) || x < 0) throw new Error(`bad ${n}`);
  return x;
};

const roots: string[] = [];
if (val("--root")) {
  roots.push(resolveRoot(val("--root") as string));
} else {
  // Discover roots the same way the plugin does: the default shared root, plus any
  // sibling roots historically used per agent under the plugin's agents base.
  roots.push(resolveRoot(DEFAULT_CONFIG.artifactRoot));
  const agentsBase = path.join(os.homedir(), ".openclaw", "plugins", "code-guard-compaction", "agents");
  for (const n of await readdir(agentsBase).catch(() => [] as string[])) {
    if (/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(n)) roots.push(path.join(agentsBase, n));
  }
}

const mb = (b: number) => `${(b / 1048576).toFixed(2)} MiB`;
let any = false;
for (const root of roots) {
  const r = await sweepRetention(root, {
    apply: flag("--apply"),
    maxAgeMs: num("--max-age-ms", RETENTION_MAX_AGE_MS),
  });
  any ||= r.bulkScanned + r.legacyScanned + r.unknownFiles + r.symlinks > 0;
  console.log(
    `${r.applied ? "APPLIED" : "dry-run"} ${r.root}: bulk ${r.bulkScanned}, legacy ${r.legacyScanned}, unknown ${r.unknownFiles}, symlinks ${r.symlinks}, errors ${r.errors}; ` +
      `remove ${r.removals.length} (${mb(r.removedBytes)})`,
  );
  for (const rem of r.removals) console.log(`  ${rem.kind} ${path.relative(root, rem.file)} (${rem.bytes} B)`);
}
if (!any) console.log("nothing to sweep");
