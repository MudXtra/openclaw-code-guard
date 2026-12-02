import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { BULK_NAME, type BulkFile } from "../src/bulk.ts";
import { createProvider } from "../src/provider.ts";
import { GUARD_MODEL } from "../src/summarize.ts";
import { makeFake } from "./support/fakeModels.ts";
import { silentLogger, tmpRoot } from "./support/tmp.ts";
import type { GuardConfig } from "../src/types.ts";

const MESSAGES = [
  { role: "user", content: "Fix the parser.\n```ts\nconst a = 1;\n```\nthanks" },
  { role: "assistant", content: [{ type: "toolResult", toolCallId: "t1", content: [{ type: "text", text: "```\noutput\n```" }] }] },
];

function harness(mode: "obedient" | "throws" | "returns-empty" | "returns-fenced" | "hangs-until-abort" = "obedient") {
  const root = tmpRoot();
  const fake = makeFake({ mode });
  const config: GuardConfig = { enabled: true, artifactRoot: root, maxSummaryTokens: 4096 };
  const provider = createProvider({ complete: fake.complete, logger: silentLogger, config });
  return { root, fake, provider };
}

describe("provider (option 2)", () => {
  it("summarize returns the exact first line, prior-reference slot and model text; publishes a valid bulk file", async () => {
    const { root, fake, provider } = harness("obedient");
    const d = await provider.core.run({ messages: MESSAGES });
    assert.equal(d.text.split("\n")[0], `Code guard file: ${d.bulkPath}`);
    assert.ok(BULK_NAME.test(path.basename(d.bulkPath)), "bulk file name matches code-guard-<32hex>.json");
    assert.ok(path.dirname(d.bulkPath) === root, "bulk file sits directly under the configured root");
    assert.ok(d.text.endsWith(d.rawOutput), "model output is appended after the plugin lines");
    const file = JSON.parse(readFileSync(d.bulkPath, "utf8")) as BulkFile;
    assert.equal(file.version, 1);
    assert.equal(file.blocks.length, d.blocks.length);
    for (let i = 0; i < file.blocks.length; i++) {
      const b = file.blocks[i]!;
      assert.equal(Buffer.from(b.bodyBase64, "base64").toString("utf8"), d.blocks[i]!.body);
      assert.equal(b.info, d.blocks[i]!.info);
    }
    const call = fake.calls[0]!;
    assert.equal(call.model, GUARD_MODEL, "model is fixed at gatekeeper/chat");
    assert.equal(call.purpose, "code-guard.summary");
    assert.equal(call.maxTokens, 4096);
    assert.equal(call.temperature, 0.2);
    assert.ok(call.systemPrompt!.includes("CODE-GUARD RULES"));
    assert.ok(call.messages[0]!.content.includes("[[CODE-GUARD-BLOCK:1]]"), "reduced input carries block markers");
    assert.ok(!call.messages[0]!.content.includes("const a = 1"), "code bytes are not sent inline");
  });

  it("enabled=false: summarize throws so the host falls back", async () => {
    const root = tmpRoot();
    const provider = createProvider({ complete: makeFake({ mode: "obedient" }).complete, logger: silentLogger, config: { enabled: false, artifactRoot: root, maxSummaryTokens: 4096 } });
    await assert.rejects(provider.summarize({ messages: MESSAGES }), /disabled/);
  });

  it("model error propagates as a provider failure (host falls back); the published file stays unreferenced by the host", async () => {
    const { root, provider } = harness("throws");
    await assert.rejects(provider.summarize({ messages: MESSAGES }), /forced model failure/);
    const { readdirSync } = await import("node:fs");
    assert.equal(readdirSync(root).filter((f) => BULK_NAME.test(f)).length, 1, "complete file exists but the host summary will not reference it");
  });

  it("empty model output is rejected", async () => {
    const { provider } = harness("returns-empty");
    await assert.rejects(provider.summarize({ messages: MESSAGES }), /model output rejected: empty/);
  });

  it("fenced model output is rejected", async () => {
    const { provider } = harness("returns-fenced");
    await assert.rejects(provider.summarize({ messages: MESSAGES }), /model output rejected: fenced-code/);
  });

  it("caller abort before the call propagates untouched", async () => {
    const { provider } = harness("obedient");
    const ac = new AbortController();
    ac.abort(new Error("stop"));
    await assert.rejects(provider.summarize({ messages: MESSAGES, signal: ac.signal }), /stop/);
  });

  it("abort during the model call propagates untouched", async () => {
    const { provider } = harness("hangs-until-abort");
    const ac = new AbortController();
    const p = provider.summarize({ messages: MESSAGES, signal: ac.signal });
    ac.abort(new Error("mid-flight"));
    await assert.rejects(p, /mid-flight/);
  });

  it("reduced messages replace every fence with its marker and keep surrounding text", async () => {
    const { provider } = harness("obedient");
    const d = await provider.core.run({ messages: MESSAGES });
    const first = d.reducedMessages[0]!.content as string;
    assert.equal(first, "Fix the parser.\n[[CODE-GUARD-BLOCK:1]]\nthanks");
    const second = d.reducedMessages[1]!.content as Array<Record<string, unknown>>;
    assert.equal((second[0]!["content"] as Array<Record<string, unknown>>)[0]!["text"], "[[CODE-GUARD-BLOCK:2]]");
    assert.equal(d.blocks.length, 2);
  });
});
