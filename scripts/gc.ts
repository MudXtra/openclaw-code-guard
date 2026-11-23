// Artifact retention sweep. Dry-run unless --apply.
//   node scripts/gc.ts [--base DIR] [--agent NAME ...] [--root DIR] [--max-age-days 30] [--max-mb 1024] [--pressure-days 7] [--grace-hours 24] [--apply]
import { readdir } from "node:fs/promises";
import path from "node:path";
import { resolveRoot } from "../src/artifacts.ts";
import { sweepRoot } from "../src/gc.ts";
import { DEFAULT_CONFIG } from "../src/types.ts";

const a = process.argv.slice(2);
const flag = (n: string) => a.includes(n);
const val = (n: string): string | undefined => (a.indexOf(n) >= 0 ? a[a.indexOf(n) + 1] : undefined);
const many = (n: string) => a.flatMap((x, i) => (x === n && a[i + 1] ? [a[i + 1] as string] : []));
const num = (n: string, d: number) => {
  const v = val(n);
  const x = v === undefined ? d : Number(v);
  if (!Number.isFinite(x) || x < 0) throw new Error(`bad ${n}`);
  return x;
};

const roots: string[] = [];
if (val("--root")) roots.push(resolveRoot(val("--root") as string));
else {
  const base = resolveRoot(val("--base") ?? DEFAULT_CONFIG.artifactBase);
  const agents = many("--agent");
  const names = agents.length ? agents : await readdir(base).catch(() => [] as string[]);
  for (const n of names) if (/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(n)) roots.push(path.join(base, n));
}
const mb = (b: number) => `${(b / 1048576).toFixed(2)} MiB`;
let any = false;
for (const root of roots) {
  const r = await sweepRoot(root, { maxAgeDays: num("--max-age-days", 30), maxBytes: num("--max-mb", 1024) * 1048576, pressureAgeDays: num("--pressure-days", 7), graceHours: num("--grace-hours", 24), apply: flag("--apply") });
  any ||= r.scanned > 0;
  console.log(`${r.applied ? "APPLIED" : "dry-run"} ${r.root}: ${r.scanned} files ${mb(r.bytes)}; remove ${r.removed.length} (${mb(r.removedBytes)}), keep ${mb(r.keptBytes)}, empty buckets removed ${r.emptyBucketsRemoved}`);
}
if (!any) console.log("nothing to sweep");
