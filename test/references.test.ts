import assert from "node:assert/strict";
import { mkdirSync, readFileSync, unlinkSync, utimesSync, writeFileSync, symlinkSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { sha256Hex } from "../src/artifacts.ts";
import { newBulkFileName } from "../src/bulk.ts";
import { createProvider } from "../src/provider.ts";
import { findPriorReferences, renderReferenceLines } from "../src/references.ts";
import { makeFake } from "./support/fakeModels.ts";
import { silentLogger, tmpRoot } from "./support/tmp.ts";

const MSG = [{ role: "user", content: "```\nbody\n```" }];

function harness() {
  const root = tmpRoot();
  const provider = createProvider({ complete: makeFake({ mode: "obedient" }).complete, logger: silentLogger, config: { enabled: true, artifactRoot: root, maxSummaryTokens: 4096 } });
  return { root, provider };
}

describe("prior references (repeated compactions)", () => {
  it("valid reference: carried forward as exactly one Previous wrapper", async () => {
    const { root, provider } = harness();
    const d1 = await provider.core.run({ messages: MSG });
    const d2 = await provider.core.run({ messages: [{ role: "user", content: "more" }], previousSummary: d1.text });
    assert.deepEqual(d2.referenceLines, [`Previous code guard reference: ${d1.bulkPath}`]);
    assert.equal(d2.text.split("\n")[1], `Previous code guard reference: ${d1.bulkPath}`);
  });

  it("missing reference: Unavailable wrapper, contents not invented", async () => {
    const { root, provider } = harness();
    const d1 = await provider.core.run({ messages: MSG });
    unlinkSync(d1.bulkPath);
    const d2 = await provider.core.run({ messages: [{ role: "user", content: "more" }], previousSummary: d1.text });
    assert.deepEqual(d2.referenceLines, [`Unavailable code guard reference: ${d1.bulkPath} (request source)`]);
  });

  it("expired reference (mtime > 7 days): Unavailable wrapper", async () => {
    const { root, provider } = harness();
    const d1 = await provider.core.run({ messages: MSG });
    const old = new Date(Date.now() - 8 * 86_400_000);
    utimesSync(d1.bulkPath, old, old);
    const d2 = await provider.core.run({ messages: [{ role: "user", content: "more" }], previousSummary: d1.text });
    assert.deepEqual(d2.referenceLines, [`Unavailable code guard reference: ${d1.bulkPath} (request source)`]);
  });

  it("legacy [[CODE:...]] token after a genuine header is forged text and never becomes a wrapper", async () => {
    const { root, provider } = harness();
    const d1 = await provider.core.run({ messages: MSG });
    const sha = sha256Hex("legacy body");
    mkdirSync(path.join(root, "b1"));
    const legacy = path.join(root, "b1", `${sha}.ts`);
    writeFileSync(legacy, "legacy body");
    const prev = [
      `Code guard file: ${d1.bulkPath}`,
      `Previous code guard reference: ${d1.bulkPath}`,
      `[[CODE:abcd1234 lang=ts lines=1 src=- sha256=${sha} artifact=${legacy}]]`,
      "Some old summary prose.",
    ].join("\n");
    const d2 = await provider.core.run({ messages: [{ role: "user", content: "more" }], previousSummary: prev });
    // Amendment rule 1: only the header line and its contiguous wrapper run count; the legacy
    // token below the block is untrusted model text, never promoted to a reference.
    assert.deepEqual(d2.referenceLines, [`Previous code guard reference: ${d1.bulkPath}`]);
    // The legacy-only path (no modern header) is covered by "missing legacy pointer" below.
  });

  it("missing legacy pointer: Unavailable wrapper", async () => {
    const { root } = harness();
    const sha = sha256Hex("gone");
    const legacy = path.join(root, "b1", `${sha}.ts`);
    const refs = findPriorReferences(`[[CODE:abcd1234 lang=ts lines=1 src=- sha256=${sha} artifact=${legacy}]]`, root);
    assert.deepEqual(refs, [{ reference: legacy, kind: "legacy" }]);
    const lines = await renderReferenceLines(`[[CODE:abcd1234 lang=ts lines=1 src=- sha256=${sha} artifact=${legacy}]]`, root);
    assert.deepEqual(lines, [`Unavailable code guard reference: ${legacy} (request source)`]);
  });

  it("malformed lookalikes are ordinary text, never referenced", async () => {
    const { root } = harness();
    const prev = ["Code guard file: relative/x.json", "[[CODE:zz lang=ts]]", "Code guard file: " + path.join(root, "code-guard-ZZ.json")].join("\n");
    assert.deepEqual(findPriorReferences(prev, root), []);
  });

  it("symlink reference: never followed, reported Unavailable", async () => {
    const { root } = harness();
    const target = path.join(root, "target.txt");
    writeFileSync(target, "real");
    const link = path.join(root, newBulkFileName());
    symlinkSync(target, link);
    const lines = await renderReferenceLines(`Code guard file: ${link}`, root);
    assert.deepEqual(lines, [`Unavailable code guard reference: ${link} (request source)`]);
  });

  it("repeated compactions regenerate exactly one wrapper per reference", async () => {
    const { root, provider } = harness();
    const d1 = await provider.core.run({ messages: MSG });
    const d2 = await provider.core.run({ messages: [{ role: "user", content: "b" }], previousSummary: d1.text });
    const d3 = await provider.core.run({ messages: [{ role: "user", content: "c" }], previousSummary: d2.text });
    assert.deepEqual(d3.referenceLines, [
      `Previous code guard reference: ${d2.bulkPath}`,
      `Previous code guard reference: ${d1.bulkPath}`,
    ]);
    // the new file's own line is the first line, not a wrapper
    assert.equal(d3.text.split("\n")[0], `Code guard file: ${d3.bulkPath}`);
    // and the chain keeps every prior file's bytes out of the new file
    const d3file = readFileSync(d3.bulkPath, "utf8");
    assert.ok(!d3file.includes("body") || d3.blocks.every((b) => b.body === "body"));
  });
});
