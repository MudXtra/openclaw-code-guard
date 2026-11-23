import assert from "node:assert/strict";
import { existsSync, mkdirSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { sweepRoot } from "../src/gc.ts";
import { tmpRoot } from "./support/tmp.ts";

const H = (c: string) => c.repeat(64);
const DAY = 86_400_000;
function put(root: string, bucket: string, name: string, bytes: number, ageDays: number, now: number) {
  const dir = path.join(root, bucket);
  mkdirSync(dir, { recursive: true });
  const f = path.join(dir, name);
  writeFileSync(f, "x".repeat(bytes));
  const t = new Date(now - ageDays * DAY);
  utimesSync(f, t, t);
  return f;
}

describe("gc sweep", () => {
  const now = Date.now();
  it("dry-run deletes nothing; apply removes only old artifacts and empty buckets", async () => {
    const root = tmpRoot();
    const oldF = put(root, "s-a", `${H("a")}.ts`, 10, 90, now);
    const newF = put(root, "s-a", `${H("b")}.ts`, 10, 1, now);
    const lonely = put(root, "s-b", `${H("c")}.py`, 10, 60, now);
    const dry = await sweepRoot(root, { maxAgeDays: 30, maxBytes: 0, graceHours: 24, apply: false, now });
    assert.equal(dry.removed.length, 2);
    assert.ok(existsSync(oldF) && existsSync(lonely));
    const res = await sweepRoot(root, { maxAgeDays: 30, maxBytes: 0, graceHours: 24, apply: true, now });
    assert.equal(res.removed.length, 2);
    assert.ok(!existsSync(oldF) && !existsSync(lonely) && existsSync(newF));
    assert.equal(res.emptyBucketsRemoved, 1);
    assert.ok(!existsSync(path.join(root, "s-b")));
  });
  it("size cap evicts oldest first and respects the grace window", async () => {
    const root = tmpRoot();
    const f1 = put(root, "s", `${H("1")}.ts`, 100, 5, now);
    const f2 = put(root, "s", `${H("2")}.ts`, 100, 3, now);
    const f3 = put(root, "s", `${H("3")}.ts`, 100, 0, now); // inside grace
    const r = await sweepRoot(root, { maxAgeDays: 0, maxBytes: 100, graceHours: 24, apply: true, now });
    assert.ok(!existsSync(f1) && !existsSync(f2) && existsSync(f3));
    assert.equal(r.removed.length, 2);
  });
  it("pressure rule: over the cap, only artifacts unused >= pressureAgeDays are evicted", async () => {
    const root = tmpRoot();
    const f10 = put(root, "s", `${H("7")}.ts`, 100, 10, now);
    const f8 = put(root, "s", `${H("8")}.ts`, 100, 8, now);
    const f3 = put(root, "s", `${H("a")}.ts`, 100, 3, now);
    const r = await sweepRoot(root, { maxAgeDays: 30, maxBytes: 150, pressureAgeDays: 7, graceHours: 24, apply: true, now });
    assert.ok(!existsSync(f10) && !existsSync(f8) && existsSync(f3), "3-day-old kept even though still over cap");
    assert.equal(r.removed.length, 2);
    const under = tmpRoot();
    const keep = put(under, "s", `${H("b")}.ts`, 100, 10, now);
    await sweepRoot(under, { maxAgeDays: 30, maxBytes: 1000, pressureAgeDays: 7, graceHours: 24, apply: true, now });
    assert.ok(existsSync(keep), "under the cap, a 10-day-old artifact is kept");
  });
  it("ignores non-artifact names, symlinks and symlinked buckets; removes stale tmp only", async () => {
    const root = tmpRoot();
    const other = tmpRoot();
    const stranger = put(root, "s", "notes.txt", 5, 400, now);
    const staleTmp = put(root, "s", `${H("d")}.ts.${"ab".repeat(6)}.tmp`, 5, 3, now);
    const freshTmp = put(root, "s", `${H("e")}.ts.${"cd".repeat(6)}.tmp`, 5, 0, now);
    const victim = put(other, "v", `${H("f")}.ts`, 5, 400, now);
    symlinkSync(victim, path.join(root, "s", `${H("9")}.ts`));
    symlinkSync(path.join(other, "v"), path.join(root, "linked"));
    await sweepRoot(root, { maxAgeDays: 30, maxBytes: 1, graceHours: 0, apply: true, now });
    assert.ok(existsSync(stranger) && existsSync(freshTmp) && existsSync(victim));
    assert.ok(!existsSync(staleTmp));
    assert.ok(existsSync(path.join(root, "s", `${H("9")}.ts`)), "symlink left alone");
  });
  it("missing root is a no-op", async () => {
    const r = await sweepRoot("/nonexistent/code-guard-gc", { maxAgeDays: 1, maxBytes: 0, graceHours: 0, apply: true });
    assert.equal(r.scanned, 0);
  });
});
