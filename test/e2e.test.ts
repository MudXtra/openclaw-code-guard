import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { readVerifiedArtifact } from "../src/artifacts.ts";
import { resolveConfig } from "../src/config.ts";
import { bodyOf, parseFences } from "../src/fences.ts";
import { decodeValue, findPlaceholders } from "../src/placeholder.ts";
import { createProvider } from "../src/provider.ts";
import { makeFake } from "./support/fakeModels.ts";
import { loadSynthetic } from "./support/corpus.ts";
import { recordingLogger, tmpRoot } from "./support/tmp.ts";

/**
 * Scripted "agent": sees ONLY the compacted summary text (no file reads, no transcript). To work on a block
 * it either copies the inlined fence or, for a pointer, reads the artifact path it was given and verifies the sha.
 */
async function agentRecover(summary: string, wantSrcSuffix: string): Promise<{ src: string; body: string; via: "inline" | "pointer" } | undefined> {
  for (const s of parseFences(summary)) {
    const src = s.info.split(/\s+/).find((w) => w.startsWith("src="));
    if (src && decodeValue(src.slice(4)).endsWith(wantSrcSuffix)) return { src: decodeValue(src.slice(4)), body: bodyOf(summary, s), via: "inline" };
  }
  for (const p of findPlaceholders(summary)) {
    if (p.src?.endsWith(wantSrcSuffix) && p.artifact && p.sha256) return { src: p.src, body: await readVerifiedArtifact(p.artifact, p.sha256), via: "pointer" };
  }
  return undefined;
}

describe("end-to-end: agent acts on the compacted text alone", () => {
  const root = tmpRoot();
  const mk = (cfg: Record<string, unknown> = {}) => {
    const fake = makeFake({ mode: "obedient", artifactRoot: root });
    return createProvider({ complete: fake.complete, logger: recordingLogger().logger, config: resolveConfig({ artifactRoot: root, ...cfg }) });
  };

  it("small active block: exact edit produced from the summary without any file re-read", async () => {
    const item = loadSynthetic().find((i) => i.id.startsWith("01-"))!;
    const original = "export function add(a: number, b: number): number {\n  return a + b;\n}\n".trimEnd(); // what the read toolResult carried
    const summary = await mk().summarize({ messages: item.messages });
    const rec = await agentRecover(summary, "/repo/src/math.ts");
    assert.ok(rec, "block + path recoverable from the summary");
    assert.equal(rec.via, "inline");
    assert.equal(rec.src, "/repo/src/math.ts");
    assert.equal(rec.body, original, "inlined bytes equal the original file text");
    // the exact edit the user asked for, produced from the summary alone
    const oldText = "return a + b;";
    assert.ok(rec.body.includes(oldText));
    const edited = rec.body.replace(oldText, "if (Number.isNaN(a)) throw new Error('nan');\n  return a + b;");
    assert.equal(edited, "export function add(a: number, b: number): number {\n  if (Number.isNaN(a)) throw new Error('nan');\n  return a + b;\n}");
    // and the edit's oldText must match the real file byte-for-byte (uniqueness included)
    assert.equal(original.split(oldText).length - 1, 1);
  });

  it("small block with multibyte/CRLF content survives byte-exact", async () => {
    const uni = loadSynthetic().find((i) => i.id.startsWith("08-"))!;
    const summary = await mk().summarize({ messages: uni.messages });
    const rec = await agentRecover(summary, "/repo/src/i18n.ts");
    assert.ok(rec);
    const want = (uni.messages[2] as { content: { text: string }[] }).content[0]!.text.replace(/^```ts\n/, "").replace(/\n```$/, "");
    assert.equal(rec.body, want);
    assert.ok(rec.body.includes("🌍") && rec.body.includes("𝒳𝒴𝒵") && rec.body.includes("​"));
  });

  it("large block resolves via artifact path + sha (verified), small one in the same transcript is inlined", async () => {
    const item = loadSynthetic().find((i) => i.id.startsWith("13-"))!;
    const summary = await mk().summarize({ messages: item.messages });
    const big = await agentRecover(summary, "/repo/big.ts");
    const small = await agentRecover(summary, "/repo/small.ts");
    assert.equal(big?.via, "pointer");
    assert.equal(small?.via, "inline");
    const origBig = (item.messages[2] as { content: { text: string }[] }).content[0]!.text.replace(/^```ts\n/, "").replace(/\n```$/, "");
    assert.equal(big!.body, origBig);
    assert.equal(small!.body, "export const small = 1;");
    assert.ok(big!.body.split("\n").length > 40);
  });

  it("pointer rejects tampered artifacts (sha mismatch)", async () => {
    const item = loadSynthetic().find((i) => i.id.startsWith("13-"))!;
    const summary = await mk().summarize({ messages: item.messages });
    const p = findPlaceholders(summary).find((x) => x.src?.endsWith("big.ts") && x.artifact)!;
    const { writeFileSync } = await import("node:fs");
    const orig = readFileSync(p.artifact!);
    writeFileSync(p.artifact!, "tampered");
    await assert.rejects(readVerifiedArtifact(p.artifact!, p.sha256!), /sha mismatch/);
    writeFileSync(p.artifact!, orig);
    assert.equal((await readVerifiedArtifact(p.artifact!, p.sha256!)).length > 100, true);
  });

  it("two compaction rounds: round-2 summary keeps round-1 pointers resolvable and stays in one bucket", async () => {
    const item = loadSynthetic().find((i) => i.id.startsWith("13-"))!;
    const round1 = await mk().summarize({ messages: item.messages });
    const more = [
      { role: "user", content: "next: look at /repo/other.ts" },
      { role: "assistant", content: [{ type: "toolCall", id: "z1", name: "read", arguments: { path: "/repo/other.ts" } }] },
      { role: "toolResult", toolCallId: "z1", toolName: "read", content: [{ type: "text", text: "```ts\nexport const other = 1;\n```" }] },
      { role: "user", content: "ok, and what about big.ts?" },
    ];
    const provider = mk({ maxInlineLines: 40 });
    const d = await provider.core.run({ messages: more, previousSummary: round1 });
    const big1 = findPlaceholders(round1).find((x) => x.src?.endsWith("big.ts"))!;
    const big2 = findPlaceholders(d.text).find((x) => x.src?.endsWith("big.ts"));
    assert.ok(big2, "big.ts pointer carried across rounds");
    assert.equal(big2!.sha256, big1.sha256);
    assert.equal(big2!.artifact, big1.artifact);
    assert.equal(d.extraction.bucket, big1.artifact!.split("/").slice(-2, -1)[0], "bucket inherited from previous summary");
    assert.ok(d.text.includes("export const other = 1;"));
  });
});
