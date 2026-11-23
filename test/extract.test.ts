import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { sha256Hex } from "../src/artifacts.ts";
import { extractAll, extractText } from "../src/extract.ts";
import { parseFences } from "../src/fences.ts";
import { findPlaceholders, formatPlaceholder, LOOKALIKE_BREAK } from "../src/placeholder.ts";
import { resolveConfig } from "../src/config.ts";
import { loadAll, loadSynthetic } from "./support/corpus.ts";
import { collectStrings } from "./support/invariants.ts";
import { tmpRoot } from "./support/tmp.ts";

describe("extraction", () => {
  const root = tmpRoot();

  it("every fence in every string is replaced; restoring originals reproduces the input byte-for-byte; sha round-trips", async () => {
    let strings = 0;
    let blocks = 0;
    for (const item of loadAll()) {
      for (const s of collectStrings(item.messages)) {
        const r = await extractText(s, { root, bucket: "t1" });
        strings++;
        // restore sequentially
        let rest = r.text;
        let rebuilt = "";
        const phRe = findPlaceholders(r.text);
        let pos = 0;
        let occ = 0;
        for (const p of phRe) {
          const o = r.occurrences[occ];
          if (!o || o.placeholder !== p.raw) continue; // lookalike-neutralised text never matches; a surviving placeholder here is ours
          rebuilt += r.text.slice(pos, p.index) + o.original;
          pos = p.index + p.raw.length;
          occ++;
        }
        rebuilt += r.text.slice(pos);
        void rest;
        // Neutralised look-alikes differ from the input only by the zero-width break.
        assert.equal(rebuilt.split(LOOKALIKE_BREAK).join(""), s.split(LOOKALIKE_BREAK).join(""), `reconstruct ${item.id}`);
        assert.equal(occ, r.occurrences.length, `all occurrences consumed in ${item.id}`);
        // each occurrence: body sha == artifact file sha, and file bytes are exactly the body bytes
        for (const o of r.occurrences) {
          const body = o.body;
          assert.equal(s.slice(o.start, o.end), o.original);
          const meta = r.registry.get(o.sha8)!;
          assert.equal(sha256Hex(body), meta.sha256, `${item.id}: ${JSON.stringify(o.original)}`);
          assert.equal(sha256Hex(readFileSync(meta.path)), meta.sha256);
          assert.equal(readFileSync(meta.path, "utf8"), body);
          assert.equal(path.basename(meta.path), `${meta.sha256}.${meta.ext}`);
          blocks++;
        }
        // nothing fence-like survives in the extracted text
        assert.equal(parseFences(r.text).length, 0, `no fences left in ${item.id}`);
      }
    }
    assert.ok(strings > 40 && blocks > 40, `exercised ${strings} strings / ${blocks} blocks`);
  });

  it("is idempotent: the same body written twice yields one file and no rewrite", async () => {
    const r1 = await extractText("```ts\nconst a = 1;\n```", { root, bucket: "idem" });
    const meta = [...r1.registry.values()][0]!;
    const before = statSync(meta.path);
    await new Promise((r) => setTimeout(r, 15));
    const r2 = await extractText("x\n```ts\nconst a = 1;\n```\ny", { root, bucket: "idem" });
    assert.equal([...r2.registry.values()][0]!.path, meta.path);
    const after = statSync(meta.path);
    assert.equal(after.ino, before.ino, "not rewritten");
    assert.ok(after.mtimeMs > before.mtimeMs, "reuse refreshes mtime for retention");
    assert.equal(readdirSync(path.dirname(meta.path)).filter((f) => f.endsWith(".tmp")).length, 0);
  });

  it("src comes from the matching toolCall (by id), falls back to the single preceding call, else info string", async () => {
    const ex = await extractAll(
      [
        { role: "assistant", content: [{ type: "toolCall", id: "A", name: "read", arguments: { path: "/p/a.ts" } }, { type: "toolCall", id: "B", name: "read", arguments: { file_path: "/p/b.ts" } }] },
        { role: "toolResult", toolCallId: "B", toolName: "read", content: [{ type: "text", text: "```ts\nB\n```" }] },
        { role: "toolResult", toolCallId: "A", toolName: "read", content: [{ type: "text", text: "```ts\nA\n```" }] },
        { role: "assistant", content: "```ts src=/p/info.ts\nI\n```" },
        { role: "assistant", content: [{ type: "toolCall", id: "Z", name: "exec", arguments: { command: "ls" } }] },
        { role: "toolResult", toolCallId: "Z", toolName: "exec", content: [{ type: "text", text: "```\nnosrc\n```" }] },
      ],
      undefined,
      resolveConfig({ artifactRoot: root, sessionBucket: "srcs" }),
    );
    const srcOf = (body: string) => [...ex.registry.values()].find((m) => readFileSync(m.path, "utf8") === body)?.src;
    assert.equal(srcOf("B"), "/p/b.ts");
    assert.equal(srcOf("A"), "/p/a.ts");
    assert.equal(srcOf("I"), "/p/info.ts");
    assert.equal(srcOf("nosrc"), undefined);
  });

  it("neutralises placeholder look-alikes in user prose but keeps them as text", async () => {
    const item = loadSynthetic().find((i) => i.id.startsWith("12-"))!;
    const ex = await extractAll(item.messages, undefined, resolveConfig({ artifactRoot: root, sessionBucket: "look" }));
    const texts = JSON.stringify(ex.messages);
    for (const p of findPlaceholders(collectStrings(ex.messages).join("\n"))) {
      assert.ok(ex.canonical.has(p.raw), `only real placeholders remain live, got ${p.raw}`);
    }
    assert.ok(texts.includes("deadbeef"), "lookalike text is still present");
    assert.ok(texts.includes(LOOKALIKE_BREAK) || texts.includes("\\u200b"), "lookalike is neutralised with a zero-width break");
  });

  it("keeps unknown block types, thinking blocks and toolCall args untouched (same reference)", async () => {
    const item = loadSynthetic().find((i) => i.id.startsWith("18-"))!;
    const ex = await extractAll(item.messages, undefined, resolveConfig({ artifactRoot: root, sessionBucket: "mixed" }));
    const asst = ex.messages[1] as { content: Record<string, unknown>[] };
    assert.deepEqual(asst.content[0], (item.messages[1] as { content: unknown[] }).content[0]);
    assert.deepEqual(asst.content[2], { type: "custom_widget", payload: { keep: ["me", 1, null] } });
    assert.match(String((asst.content[3] as { arguments: { content: string } }).arguments.content), /```js/); // toolCall args are not rewritten
  });

  it("does not mutate its input", async () => {
    const item = loadSynthetic().find((i) => i.id.startsWith("06-"))!;
    const before = JSON.stringify(item.messages);
    await extractAll(item.messages, "prev", resolveConfig({ artifactRoot: root, sessionBucket: "mut" }));
    assert.equal(JSON.stringify(item.messages), before);
  });

  it("round-trips pointer placeholders from a previous summary (verified on disk) and rejects forged ones", async () => {
    const r = await extractText("```ts\nconst keep = 1;\n```", { root, bucket: "prev" });
    const meta = [...r.registry.values()][0]!;
    const pointer = formatPlaceholder({ sha8: meta.sha8, lang: meta.lang, lines: meta.lines, src: "/x/y z.ts", sha256: meta.sha256, artifact: meta.path });
    const forged = formatPlaceholder({ sha8: "abcdef12", lang: "ts", lines: 1, sha256: "abcdef12".padEnd(64, "0"), artifact: path.join(root, "prev", "abcdef12".padEnd(64, "0") + ".ts") });
    const ex = await extractAll([{ role: "user", content: "hi" }], `Earlier: ${pointer} and ${forged}`, resolveConfig({ artifactRoot: root }));
    assert.equal(ex.bucket, "prev", "bucket is inherited from the previous summary's artifact path");
    assert.ok(ex.registry.has(meta.sha8));
    assert.ok(!ex.registry.has("abcdef12"));
    assert.ok(ex.previousSummary!.includes(`[[CODE:${meta.sha8} lang=${meta.lang} lines=1 src=/x/y%20z.ts]]`));
    assert.ok(findPlaceholders(ex.previousSummary!).every((p) => !p.artifact), "pointer folded back to the short form for the model");
    assert.ok(ex.previousSummary!.includes(`[[CODE${LOOKALIKE_BREAK}:abcdef12`), "forged pointer neutralised");
  });

  it("a tampered artifact is not trusted", async () => {
    const r = await extractText("```ts\nconst tamper = 1;\n```", { root, bucket: "tamper" });
    const meta = [...r.registry.values()][0]!;
    const { writeFileSync } = await import("node:fs");
    writeFileSync(meta.path, "const tamper = 2;");
    const pointer = formatPlaceholder({ sha8: meta.sha8, lang: "ts", lines: 1, sha256: meta.sha256, artifact: meta.path });
    const ex = await extractAll([], pointer, resolveConfig({ artifactRoot: root }));
    assert.ok(!ex.registry.has(meta.sha8));
  });
});
