import assert from "node:assert/strict";
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { BULK_NAME, newBulkFileName } from "../src/bulk.ts";
import entry from "../src/index.ts";
import { RETENTION_MAX_AGE_MS, sweepRetention } from "../src/gc.ts";
import { makeFake } from "./support/fakeModels.ts";
import { silentLogger, tmpRoot } from "./support/tmp.ts";

const DAY = 86_400_000;
const NOW = 1_767_225_600_000; // fixed clock: 2026-01-01T00:00:00Z

function mkFile(root: string, rel: string, ageMs: number, content = "x"): string {
  const file = path.join(root, rel);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content);
  utimesSync(file, new Date(NOW - ageMs), new Date(NOW - ageMs));
  return file;
}

describe("retention sweep (code-guard-retention)", () => {
  it("7x24h boundary: just under kept, just over removed, exactly 7d kept (strictly greater)", async () => {
    const root = tmpRoot();
    const fresh = mkFile(root, newBulkFileName(), DAY);
    const exact = mkFile(root, newBulkFileName(), RETENTION_MAX_AGE_MS);
    const over = mkFile(root, newBulkFileName(), RETENTION_MAX_AGE_MS + 60_000);
    const r = await sweepRetention(root, { apply: true, now: NOW });
    assert.equal(r.bulkScanned, 3);
    assert.deepEqual(r.removals.map((x) => x.file), [over]);
    assert.ok(existsSync(fresh) && existsSync(exact) && !existsSync(over));
    assert.equal(r.errors, 0);
  });

  it("legacy buckets, unknown names and symlinks: counts are truthful, nothing else touched", async () => {
    const root = tmpRoot();
    const sha = "a".repeat(64);
    const freshLegacy = mkFile(root, path.join("s-0123456789abcdef", `${sha}.ts`), DAY, "fresh");
    const oldLegacy = mkFile(root, path.join("s-0123456789abcdef", `${"b".repeat(64)}.json`), 8 * DAY, "old");
    const unknownInBucket = mkFile(root, path.join("s-0123456789abcdef", "notes.txt"), 8 * DAY);
    const oldBulk = mkFile(root, newBulkFileName(), 8 * DAY, "bulk");
    const unknownTop = mkFile(root, "README.txt", 8 * DAY);
    symlinkSync(freshLegacy, path.join(root, "s-0123456789abcdef", "link"));
    symlinkSync(oldBulk, path.join(root, "slink"));
    const r = await sweepRetention(root, { apply: true, now: NOW });
    assert.deepEqual(
      r.removals.map((x) => `${x.kind}:${path.relative(root, x.file)}`).sort(),
      [`bulk:${path.basename(oldBulk)}`, `legacy:${path.join("s-0123456789abcdef", `${"b".repeat(64)}.json`)}`].sort(),
    );
    assert.equal(r.unknownFiles, 2); // README.txt + s-0123456789abcdef/notes.txt
    assert.equal(r.symlinks, 2);
    assert.equal(r.errors, 0);
    assert.ok(existsSync(freshLegacy) && existsSync(unknownInBucket) && existsSync(unknownTop));
    // lstat: the symlink itself must survive; slink's target was removed, so it is now dangling
    assert.ok(lstatSync(path.join(root, "s-0123456789abcdef", "link")).isSymbolicLink() && existsSync(path.join(root, "s-0123456789abcdef", "link")));
    assert.ok(lstatSync(path.join(root, "slink")).isSymbolicLink() && !existsSync(path.join(root, "slink")));
    assert.ok(existsSync(path.join(root, "s-0123456789abcdef")), "directories are never deleted");
  });

  it("no pressure deletion: many fresh files are all kept", async () => {
    const root = tmpRoot();
    for (let i = 0; i < 50; i++) mkFile(root, newBulkFileName(), DAY);
    const r = await sweepRetention(root, { apply: true, now: NOW });
    assert.equal(r.bulkScanned, 50);
    assert.equal(r.removals.length, 0);
    assert.equal(readdirSync(root).length, 50);
  });

  it("dry run lists removals without deleting; applied run deletes", async () => {
    const root = tmpRoot();
    const old = mkFile(root, newBulkFileName(), 8 * DAY, "abc");
    const dry = await sweepRetention(root, { apply: false, now: NOW });
    assert.equal(dry.applied, false);
    assert.deepEqual(dry.removals, [{ file: old, kind: "bulk", bytes: 3 }]);
    assert.ok(existsSync(old));
    const wet = await sweepRetention(root, { apply: true, now: NOW });
    assert.equal(wet.removals.length, 1);
    assert.ok(!existsSync(old));
  });

  it("a symlinked root is never followed (counted as error)", async () => {
    const real = tmpRoot();
    const holder = tmpRoot();
    mkFile(real, newBulkFileName(), 8 * DAY);
    const link = path.join(holder, "rootlink");
    symlinkSync(real, link);
    const r = await sweepRetention(link, { apply: true, now: NOW });
    assert.equal(r.errors, 1);
    assert.equal(r.removals.length, 0);
    assert.equal(readdirSync(real).length, 1);
  });

  it("missing root: empty report, no error", async () => {
    const r = await sweepRetention(path.join(tmpRoot(), "nope"), { apply: true, now: NOW });
    assert.equal(r.errors, 0);
    assert.equal(r.removals.length, 0);
  });

  it("service registration: apiVersion 2, startup + hourly schedule, stop", async () => {
    const root = tmpRoot();
    const old = mkFile(root, newBulkFileName(), 8 * DAY);
    const providers: unknown[] = [];
    const services: any[] = [];
    entry.register({
      id: "code-guard",
      pluginConfig: { artifactRoot: root },
      logger: silentLogger,
      runtime: { llm: { complete: async () => ({ text: "ok" }) } },
      registerCompactionProvider: (p: unknown) => void providers.push(p),
      registerService: (s: unknown) => void services.push(s),
    } as any);
    const svc = services.find((s) => s.id === "code-guard-retention");
    assert.ok(svc, "code-guard-retention service registered");
    assert.equal(svc.apiVersion, 2);
    const scheduled: any[] = [];
    let stopped = 0;
    const scheduler: any = {
      version: 1,
      signal: new AbortController().signal,
      now: () => NOW,
      schedule: (p: unknown) => {
        scheduled.push(p);
        return { cancel: () => {}, stop: async () => void stopped++ };
      },
      scope: () => scheduler,
      beginClose: () => {},
      stop: async () => {},
    };
    await svc.start({ scheduler });
    assert.equal(scheduled.length, 1);
    assert.equal(scheduled[0].id, "code-guard-retention-sweep");
    assert.equal(scheduled[0].delayMs, 0);
    assert.equal(scheduled[0].everyMs, 3_600_000);
    await scheduled[0].run(); // the scheduled run performs the sweep
    assert.ok(!existsSync(old), "startup sweep removed the expired file");
    await svc.stop({ scheduler });
    assert.equal(stopped, 1);
  });
});
