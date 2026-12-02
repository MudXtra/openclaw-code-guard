import assert from "node:assert/strict";
import { existsSync, mkdirSync, utimesSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { newBulkFileName } from "../src/bulk.ts";
import { LEGACY_BUCKET, sweepRetention } from "../src/gc.ts";
import { classifyReferencePath, isLegacyPath, parsePriorHeader } from "../src/references.ts";
import { tmpRoot } from "./support/tmp.ts";

/**
 * Review L2 tests: the legacy bucket pattern is exactly `s-<16 lowercase hex>`, shared by the
 * sweep (gc.ts) and legacy reference recognition (references.ts). Both directions per rule.
 */

const DAY = 86_400_000;
const NOW = 1_767_225_600_000; // fixed clock: 2026-01-01T00:00:00Z
const MATCH = "s-0123456789abcdef";
const SHA_A = "a".repeat(64);
const SHA_B = "b".repeat(64);

function plant(root: string, rel: string, ageMs: number, content = "x"): string {
  const file = path.join(root, rel);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content);
  utimesSync(file, new Date(NOW - ageMs), new Date(NOW - ageMs));
  return file;
}

describe("sweep bucket recognition (narrowed legacy bucket pattern)", () => {
  it("the shared constant is exactly ^s-[0-9a-f]{16}$", () => {
    assert.ok(LEGACY_BUCKET.test("s-0123456789abcdef"));
    for (const bad of ["b1", ".openclaw-cli-images", "s-123", "s-ABCDEF0123456789", "x-0123456789abcdef", "s-0123456789abcde", "s-0123456789abcdef0", "S-0123456789abcdef"]) {
      assert.ok(!LEGACY_BUCKET.test(bad), `must not match "${bad}"`);
    }
  });

  it("an old <64hex>.<ext> file inside an s-<16hex> bucket is removed", async () => {
    const root = tmpRoot();
    const old = plant(root, path.join(MATCH, `${SHA_A}.ts`), 8 * DAY);
    const r = await sweepRetention(root, { apply: true, now: NOW });
    assert.deepEqual(r.removals.map((x) => path.relative(root, x.file)), [path.join(MATCH, `${SHA_A}.ts`)]);
    assert.ok(!existsSync(old), "the matching-bucket legacy file must be removed");
    assert.equal(r.legacyScanned, 1);
    assert.equal(r.unknownFiles, 0);
    assert.equal(r.errors, 0);
  });

  it("the same file in .openclaw-cli-images, s-123, s-<16hex uppercase> and x-<16hex> buckets is kept and each bucket counted unknown", async () => {
    const root = tmpRoot();
    const names = [".openclaw-cli-images", "s-123", "s-ABCDEF0123456789", "x-0123456789abcdef"];
    const files = names.map((n) => plant(root, path.join(n, `${SHA_A}.ts`), 8 * DAY));
    const r = await sweepRetention(root, { apply: true, now: NOW });
    assert.equal(r.removals.length, 0, "nothing may be removed from non-matching buckets");
    assert.equal(r.unknownFiles, names.length, "each non-matching directory is counted as unknown");
    assert.equal(r.legacyScanned, 0, "non-matching buckets are never entered");
    for (const f of files) assert.ok(existsSync(f), `${f} must be kept`);
  });
});

describe("legacy reference recognition (narrowed legacy bucket pattern)", () => {
  it("a legacy path in a non-matching bucket is ordinary text, not a reference", () => {
    const root = tmpRoot();
    for (const bucket of [".openclaw-cli-images", "s-123", "s-ABCDEF0123456789", "x-0123456789abcdef"]) {
      const ref = path.join(root, bucket, `${SHA_A}.ts`);
      assert.equal(isLegacyPath(ref, root), false, `${bucket} must not be a legacy path`);
      assert.equal(classifyReferencePath(ref, root), undefined, `${bucket} must not be a reference`);
    }
    // A wrapper line naming such a path is ordinary text: the header block ends after the bulk header.
    const bulk = path.join(root, newBulkFileName());
    const header = parsePriorHeader(`Code guard file: ${bulk}\nPrevious code guard reference: ${path.join(root, "s-123", `${SHA_A}.ts`)}\nModel prose`, root);
    assert.equal(header.modern, true);
    assert.deepEqual(header.refs.map((r) => r.reference), [bulk], "the non-matching wrapper is not promoted");
  });

  it("a legacy path in a matching bucket is still recognized", () => {
    const root = tmpRoot();
    const ref = path.join(root, MATCH, `${SHA_B}.ts`);
    assert.equal(isLegacyPath(ref, root), true);
    assert.equal(classifyReferencePath(ref, root), "legacy");
    const bulk = path.join(root, newBulkFileName());
    const header = parsePriorHeader(`Code guard file: ${bulk}\nPrevious code guard reference: ${ref}\nModel prose`, root);
    assert.equal(header.modern, true);
    assert.deepEqual(header.refs, [
      { reference: bulk, kind: "bulk" },
      { reference: ref, kind: "legacy" },
    ]);
  });
});
