import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { resolveRoot } from "../src/artifacts.ts";
import { newBulkFileName } from "../src/bulk.ts";
import { resolveConfig } from "../src/config.ts";
import { CodeGuardError } from "../src/types.ts";
import { sweepRetention } from "../src/gc.ts";

/**
 * Review L2 root tests: an artifactRoot that is relative, `/`, the user's HOME, or any other
 * ancestor of `~/.openclaw` is refused at config resolution AND by a direct sweepRetention call
 * (scripts/gc.ts --root goes through it), removing nothing and reporting an error. `~` and
 * `~/...` are still expanded; `~` alone is HOME and is refused. The default root and another
 * absolute path under `~/.openclaw` are accepted.
 *
 * HOME is pointed at a throwaway directory for this file so the checks run against a controlled
 * `~/.openclaw` without touching the real one.
 */

const DAY = 86_400_000;
const NOW = 1_767_225_600_000; // fixed clock: 2026-01-01T00:00:00Z

const fakeHome = mkdtempSync(path.join(os.tmpdir(), "code-guard-home-"));
const savedHome = process.env["HOME"];
process.env["HOME"] = fakeHome;
after(() => {
  if (savedHome === undefined) delete process.env["HOME"];
  else process.env["HOME"] = savedHome;
  rmSync(fakeHome, { recursive: true, force: true });
});

function plant(root: string, rel: string, ageMs: number, content = "x"): string {
  const file = path.join(root, rel);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content);
  utimesSync(file, new Date(NOW - ageMs), new Date(NOW - ageMs));
  return file;
}

function expectRefused(raw: string): void {
  assert.throws(
    () => resolveConfig({ artifactRoot: raw }),
    (err: unknown) => err instanceof CodeGuardError && err.code === "config",
    `resolveConfig must refuse "${raw}" with a config error`,
  );
}

async function expectSweepRefused(raw: string, planted?: string): Promise<void> {
  await assert.rejects(
    () => sweepRetention(raw, { apply: true, now: NOW }),
    (err: unknown) => err instanceof CodeGuardError && err.code === "config",
    `sweepRetention must refuse "${raw}" with a config error`,
  );
  if (planted !== undefined) assert.ok(existsSync(planted), `planted file for "${raw}" must survive`);
}

describe("artifactRoot validation (refuses relative, /, HOME and ancestors of ~/.openclaw)", () => {
  it("relative roots `plugins/x` and `./x` are refused at config resolution and by sweepRetention", async () => {
    for (const raw of ["plugins/x", "./x"]) {
      expectRefused(raw);
      await expectSweepRefused(raw);
    }
  });

  it("`/` is refused at config resolution and by sweepRetention", async () => {
    expectRefused("/"); // nothing can be planted in `/` here; the refusal itself proves nothing was removed
    await expectSweepRefused("/");
  });

  it("`~` alone (HOME) and the literal HOME path are refused, with a planted matching file left in place", async () => {
    const planted = plant(fakeHome, newBulkFileName(), DAY); // fresh bulk file: would never be removed anyway, but must not even be scanned
    expectRefused("~");
    await expectSweepRefused("~", planted);
    expectRefused(fakeHome);
    await expectSweepRefused(fakeHome, planted);
    assert.ok(existsSync(planted));
  });

  it("the parent of ~/.openclaw above HOME (`/tmp` here) is refused with a planted file left in place", async () => {
    // fakeHome lives under os.tmpdir(), so /tmp is an ancestor of ~/.openclaw above HOME itself.
    const planted = plant(os.tmpdir(), `code-guard-ancestor-${newBulkFileName()}`, DAY);
    expectRefused(os.tmpdir());
    await expectSweepRefused(os.tmpdir(), planted);
    rmSync(planted);
  });

  it("a root reached through a symlinked parent that resolves to HOME is refused with a planted file left in place", async () => {
    // Sentinel LOW L2 residual / Merrick finding 4: `/tmp/x/hlink` -> parent of fakeHome makes
    // `/tmp/x/hlink/<user>` a different lexical path from HOME that resolveRoot accepts, but its
    // real path is HOME. The sweep must refuse it (one error) and remove nothing.
    const linkDir = mkdtempSync(path.join(os.tmpdir(), "code-guard-link-"));
    const link = path.join(linkDir, "hlink");
    symlinkSync(path.dirname(fakeHome), link); // /tmp/x/hlink -> /tmp
    const viaLink = path.join(link, path.basename(fakeHome)); // /tmp/x/hlink/<user>
    const planted = plant(fakeHome, newBulkFileName(), 8 * DAY); // old bulk file: a real sweep would remove it
    const report = await sweepRetention(viaLink, { apply: true, now: NOW });
    assert.equal(report.errors, 1, "the symlinked-parent root resolving to HOME must count one error");
    assert.equal(report.removals.length, 0, "nothing may be removed from a refused root");
    assert.ok(existsSync(planted), "the planted file in HOME must survive");
    rmSync(planted);
    rmSync(linkDir, { recursive: true, force: true });
  });

  it("the default root and another absolute path under ~/.openclaw are accepted", async () => {
    // Default root (missing here): accepted, sweeps to an empty report.
    const cfg = resolveConfig({});
    assert.equal(cfg.artifactRoot, "~/.openclaw/plugins/code-guard-compaction/agents/_shared");
    const empty = await sweepRetention(resolveRoot(cfg.artifactRoot), { apply: true, now: NOW });
    assert.equal(empty.root, path.join(fakeHome, ".openclaw/plugins/code-guard-compaction/agents/_shared"));
    assert.equal(empty.removals.length, 0);
    assert.equal(empty.errors, 0);

    // Another absolute path under ~/.openclaw: accepted and actually sweeps.
    const under = path.join(fakeHome, ".openclaw/plugins/code-guard-compaction/test-root");
    const fresh = plant(under, newBulkFileName(), DAY);
    const old = plant(under, newBulkFileName(), 8 * DAY);
    resolveConfig({ artifactRoot: under });
    const r = await sweepRetention(under, { apply: true, now: NOW });
    assert.deepEqual(r.removals.map((x) => path.basename(x.file)), [path.basename(old)]);
    assert.ok(existsSync(fresh) && !existsSync(old));

    // The `~/...` spelling of the same location is accepted too.
    resolveConfig({ artifactRoot: "~/.openclaw/plugins/code-guard-compaction/test-root" });
  });
});
