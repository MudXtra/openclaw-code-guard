import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { resolveConfig } from "../src/config.ts";
import { rankSentences, splitSentences } from "../src/extractive.ts";
import { CodeGuardCore } from "../src/provider.ts";
import { findPlaceholders } from "../src/placeholder.ts";
import { loadAll } from "./support/corpus.ts";
import { measureRun } from "./support/invariants.ts";
import { silentLogger, tmpRoot } from "./support/tmp.ts";

const items = loadAll();

describe("extractive mode (no model call)", () => {
  const root = tmpRoot();
  const calls: unknown[] = [];
  const core = new CodeGuardCore({
    complete: async (r) => {
      calls.push(r);
      throw new Error("model must not be called in extractive mode");
    },
    logger: silentLogger,
    config: resolveConfig({ artifactRoot: root, mode: "extractive" }),
  });

  it(`corpus (${items.length}): never calls the model, validates, stays under the size cap, keeps every required block`, async () => {
    let produced = 0;
    for (const it of items) {
      let res;
      try {
        res = await core.run({ messages: it.messages, ...(it.previousSummary ? { previousSummary: it.previousSummary } : {}) });
      } catch (e) {
        // A deterministic summary may be rejected by validation; that must be a clean fallback signal, not a crash.
        assert.match(String((e as Error).message), /extractive summary failed validation/, `${it.id}: ${(e as Error).message}`);
        continue;
      }
      produced++;
      const text = res.text;
      assert.ok(text.length > 0);
      assert.ok(text.length <= 7500 + 600, `${it.id}: ${text.length} chars`);
      const m = measureRun(res, 40);
      assert.ok(m.fencesBalanced && m.fenceLengthValid && m.parserRoundTrip, `${it.id}: fence invariants`);
      assert.equal(m.unmatchedOutputBlocks, 0, `${it.id}: output fence not backed by an artifact`);
      assert.equal(m.inlinedCorrect, m.inlinedExpected, `${it.id}: inlined bytes differ from artifact`);
      const present = new Set(findPlaceholders(text).map((p) => p.sha8));
      for (const s of res.active) {
        const inlined: boolean = res.rehydration.inlined.some((x) => x.sha8 === s) || present.has(s);
        assert.ok(inlined, `${it.id}: required block ${s} missing`);
      }
    }
    assert.equal(calls.length, 0);
    assert.ok(produced >= Math.ceil(items.length * 0.8), `only ${produced}/${items.length} produced`);
  });

  it("deterministic: same input gives identical output", async () => {
    const it = items.find((x) => x.messages.length > 4) ?? items[0]!;
    const a = await core.run({ messages: it.messages });
    const b = await core.run({ messages: it.messages });
    assert.equal(a.text, b.text);
  });

  it("keeps the latest user request, masks old tool output, surfaces errors", async () => {
    const big = "line\n".repeat(500) + "Error: ENOENT /tmp/x not found\n";
    const res = await core.run({
      messages: [
        { role: "user", content: "first ask: refactor the parser" },
        { role: "assistant", content: [{ type: "toolCall", id: "1", name: "exec", arguments: { command: "ls" } }] },
        { role: "toolResult", toolCallId: "1", toolName: "exec", content: [{ type: "text", text: big }] },
        { role: "assistant", content: "I tried listing and hit an error because the path is missing." },
        { role: "user", content: "LATEST: now fix the ENOENT" },
      ],
    });
    assert.match(res.text, /LATEST: now fix the ENOENT/);
    assert.match(res.text, /ENOENT/);
    assert.ok(!res.text.includes("line\nline\nline\nline"), "tool output not copied verbatim");
  });
});

describe("extractive: original goal", () => {
  it("pins the first user request even when many later ones exist", async () => {
    const root = tmpRoot();
    const core = new CodeGuardCore({ complete: async () => { throw new Error("no"); }, logger: silentLogger, config: resolveConfig({ artifactRoot: root, mode: "extractive" }) });
    const messages = Array.from({ length: 30 }, (_, i) => ({ role: i % 2 ? "assistant" : "user", content: i === 0 ? "ORIGINAL GOAL: migrate the billing parser" : `message ${i} about something`, })) as any;
    const res = await core.run({ messages });
    assert.match(res.text, /ORIGINAL GOAL: migrate the billing parser/);
  });
});

describe("textrank-lite", () => {
  it("splits and ranks deterministically", () => {
    const s = splitSentences("Parser fails on tabs. Parser fix handles tabs in lexer.\n\nUnrelated lunch note.");
    assert.equal(s.length, 3);
    const r1 = rankSentences(s);
    assert.deepEqual(r1, rankSentences(s));
    assert.ok((r1[0] as number) > (r1[2] as number) || (r1[1] as number) > (r1[2] as number));
  });
});
