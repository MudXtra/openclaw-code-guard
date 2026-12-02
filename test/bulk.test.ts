import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { sha256Hex } from "../src/artifacts.ts";
import { BULK_NAME, buildBulkFile, newBulkFileName, publishBulkFile, publishFile, serializeBulkFile, type BulkFile } from "../src/bulk.ts";
import { extractCode } from "../src/extract.ts";
import { createProvider } from "../src/provider.ts";
import { makeFake } from "./support/fakeModels.ts";
import { silentLogger, tmpRoot as freshRoot } from "./support/tmp.ts";

describe("bulk file (build contract)", () => {
  it("byte/base64/sha256/order round trip incl. CRLF, Unicode, empty and repeated blocks, unclosed fence", () => {
    const bodies = [
      { info: "ts", body: "const a = 1;\r\nconst b = 2;\r\n" }, // CRLF
      { info: "text markdown", body: "héllo 🌍 — unicode ✓" }, // Unicode + full info string
      { info: "", body: "" }, // empty block
      { info: "ts", body: "const a = 1;\r\nconst b = 2;\r\n" }, // repeated occurrence, same body
      { info: "sh", body: "echo unclosed" }, // unterminated fence body
    ];
    const file = buildBulkFile(bodies);
    assert.equal(file.version, 1);
    assert.equal(file.blocks.length, bodies.length);
    const text = serializeBulkFile(file);
    const parsed = JSON.parse(text) as BulkFile;
    parsed.blocks.forEach((b, i) => {
      assert.equal(b.info, bodies[i]!.info, `info preserved at ${i}`);
      assert.equal(Buffer.from(b.bodyBase64, "base64").toString("utf8"), bodies[i]!.body, `exact bytes at ${i}`);
      assert.equal(b.sha256, sha256Hex(Buffer.from(bodies[i]!.body, "utf8")), `sha256 of decoded body at ${i}`);
      assert.match(b.sha256, /^[0-9a-f]{64}$/);
    });
    // order is the input order (duplicates kept as separate occurrences)
    assert.equal(parsed.blocks[0]!.bodyBase64, parsed.blocks[3]!.bodyBase64);
  });

  it("unclosed fence extraction takes the body through end of the text field", () => {
    const ex = extractCode([{ role: "user", content: "```ts\nlet x = 1;" }], undefined);
    assert.equal(ex.blocks.length, 1);
    assert.equal(ex.blocks[0]!.body, "let x = 1;");
    assert.equal(ex.reducedMessages[0]!.content, "[[CODE-GUARD-BLOCK:1]]");
  });

  it("zero-block compaction still publishes one valid file", async () => {
    const root = freshRoot();
    const provider = createProvider({ complete: makeFake({ mode: "obedient" }).complete, logger: silentLogger, config: { enabled: true, artifactRoot: root, maxSummaryTokens: 4096 } });
    const d = await provider.core.run({ messages: [{ role: "user", content: "no code here" }] });
    const file = JSON.parse(readFileSync(d.bulkPath, "utf8")) as BulkFile;
    assert.deepEqual(file, { version: 1, blocks: [] });
  });

  it("names are unique and match the exact pattern", () => {
    const seen = new Set<string>();
    for (let i = 0; i < 200; i++) {
      const n = newBulkFileName();
      assert.match(n, /^code-guard-[0-9a-f]{32}\.json$/);
      seen.add(n);
    }
    assert.equal(seen.size, 200);
  });

  it("publish never overwrites an existing destination (EEXIST) and keeps the old content", async () => {
    const root = freshRoot();
    const name = newBulkFileName();
    const first = serializeBulkFile(buildBulkFile([{ info: "ts", body: "first" }]));
    await publishFile(root, name, first);
    const second = serializeBulkFile(buildBulkFile([{ info: "ts", body: "second" }]));
    await assert.rejects(publishFile(root, name, second), /bulk publish failed: EEXIST/);
    assert.equal(readFileSync(path.join(root, name), "utf8"), first);
  });

  it("concurrent writers produce distinct valid files without overwrites", async () => {
    const root = freshRoot();
    const mk = (body: string) => publishBulkFile(root, serializeBulkFile(buildBulkFile([{ info: "txt", body }])));
    const paths = await Promise.all([mk("A"), mk("B"), mk("C"), mk("D")]);
    assert.equal(new Set(paths).size, 4);
    for (const p of paths) {
      const f = JSON.parse(readFileSync(p, "utf8")) as BulkFile;
      assert.equal(f.blocks.length, 1);
    }
    assert.equal(readdirSync(root).filter((f) => BULK_NAME.test(f)).length, 4);
  });

  it("temp files are cleaned up on success and on publish failure", async () => {
    const root = freshRoot();
    const name = newBulkFileName();
    await publishFile(root, name, "{}");
    assert.equal(readdirSync(root).filter((f) => f.startsWith(".tmp-")).length, 0);
    await assert.rejects(publishFile(root, name, "{}")); // EEXIST path cleans its temp
    assert.equal(readdirSync(root).filter((f) => f.startsWith(".tmp-")).length, 0);
  });
});
