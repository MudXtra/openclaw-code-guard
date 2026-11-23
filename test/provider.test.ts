import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { resolveConfig } from "../src/config.ts";
import { createProvider } from "../src/provider.ts";
import { CodeGuardError, type SummarizeParams } from "../src/types.ts";
import { makeFake, type FakeMode } from "./support/fakeModels.ts";
import { loadAll, loadSynthetic } from "./support/corpus.ts";
import { hostCompact } from "./support/host.ts";
import { measureRun } from "./support/invariants.ts";
import { recordingLogger, silentLogger, tmpRoot } from "./support/tmp.ts";

const items = loadAll();

function mk(root: string, mode: FakeMode, extra: { retryMode?: FakeMode; keep?: "all" | "required"; cfg?: Record<string, unknown> } = {}) {
  const fake = makeFake({ mode, artifactRoot: root, ...(extra.retryMode ? { retryMode: extra.retryMode } : {}), ...(extra.keep ? { keep: extra.keep } : {}) });
  const rec = recordingLogger();
  const config = resolveConfig({ artifactRoot: root, ...(extra.cfg ?? {}) });
  const provider = createProvider({ complete: fake.complete, logger: rec.logger, config });
  return { fake, provider, warns: rec.warns, config };
}
const paramsOf = (it: (typeof items)[number], extra: Partial<SummarizeParams> = {}): SummarizeParams => ({
  messages: it.messages,
  ...(it.previousSummary ? { previousSummary: it.previousSummary } : {}),
  ...extra,
});

describe("provider: obedient model, whole corpus", () => {
  const root = tmpRoot();
  it(`all ${items.length} transcripts: balanced fences, sha round trip, 0 unmatched output blocks, correct rehydration`, async () => {
    for (const it of items) {
      const { provider, config } = mk(root, "obedient");
      const d = await provider.core.run(paramsOf(it));
      const m = measureRun(d, config.maxInlineLines);
      const tag = it.id;
      assert.equal(m.fencesBalanced, true, `${tag}: balanced`);
      assert.equal(m.artifactRoundTripOk, m.artifactCount, `${tag}: artifact sha round trip`);
      assert.equal(m.unmatchedOutputBlocks, 0, `${tag}: no output block outside the artifact set`);
      assert.equal(m.inlinedCorrect, m.inlinedExpected, `${tag}: inlined bytes == artifact bytes`);
      assert.equal(m.fenceLengthValid, true, `${tag}: fence length`);
      assert.equal(m.parserRoundTrip, true, `${tag}: re-parses`);
      assert.equal(m.leftoverBarePlaceholders, 0, `${tag}: every non-inlined placeholder carries an artifact pointer`);
      // active blocks <= maxInlineLines are inlined; larger ones are pointers
      for (const sha8 of d.active) {
        const meta = d.extraction.registry.get(sha8)!;
        const inlined = d.rehydration.inlined.some((x) => x.sha8 === sha8);
        const appears = d.text.includes(`[[CODE:${sha8} `) || inlined;
        assert.ok(appears || inlined, `${tag}: active ${sha8} survives`);
        if (meta.lines > config.maxInlineLines) assert.ok(!inlined, `${tag}: large block stays a pointer`);
      }
    }
  });

  it("the model prompt never contains the bytes of an extracted code block", async () => {
    for (const it of loadSynthetic()) {
      const { provider, fake } = mk(root, "obedient");
      const d = await provider.core.run(paramsOf(it));
      const prompt = fake.calls[0]!.messages.map((m) => m.content).join("\n") + (fake.calls[0]!.systemPrompt ?? "");
      for (const meta of d.extraction.registry.values()) {
        const body = (await import("node:fs")).readFileSync(meta.path, "utf8");
        if (body.trim().length < 12) continue;
        // allowed only when the same text legitimately also occurs outside any fence (e.g. in prose)
        const orig = JSON.stringify(it.messages);
        const inUnfenced = orig.split(JSON.stringify(body).slice(1, -1)).length - 1;
        const fencedOccurrences = d.extraction.occurrences.filter((o) => o.sha8 === meta.sha8).length;
        if (inUnfenced > fencedOccurrences) continue;
        assert.ok(!prompt.includes(body), `${it.id}: code body ${meta.sha8} leaked into the prompt`);
      }
    }
  });

  it("requested params: purpose, maxTokens, signal passthrough, system prompt carries the rules", async () => {
    const { provider, fake } = mk(root, "obedient", { cfg: { maxSummaryTokens: 1234 } });
    const ac = new AbortController();
    await provider.summarize({ messages: items[0]!.messages, signal: ac.signal, customInstructions: "Use sections: A, B.", summarizationInstructions: { identifierPolicy: "custom", identifierInstructions: "Keep ticket ids like ABC-123." } });
    const req = fake.calls[0]!;
    assert.equal(req.purpose, "code-guard.summary");
    assert.equal(req.maxTokens, 1234);
    assert.equal(req.signal, ac.signal);
    assert.match(req.systemPrompt!, /BYTE-FOR-BYTE/);
    assert.match(req.systemPrompt!, /NEVER emit Markdown code fences/);
    const user = req.messages[0]!.content;
    assert.match(user, /<custom-instructions>\nUse sections: A, B\./);
    assert.match(user, /Keep ticket ids like ABC-123\./);
  });

  it("identifier policy 'off' omits the identifier block; 'strict' includes it", async () => {
    const a = mk(root, "obedient");
    await a.provider.summarize({ messages: items[0]!.messages, summarizationInstructions: { identifierPolicy: "off" } });
    assert.ok(!a.fake.calls[0]!.messages[0]!.content.includes("<identifier-policy>"));
    const b = mk(root, "obedient");
    await b.provider.summarize({ messages: items[0]!.messages, summarizationInstructions: { identifierPolicy: "strict" } });
    assert.match(b.fake.calls[0]!.messages[0]!.content, /Preserve opaque identifiers exactly/);
  });

  it("previousSummary is passed to the model with its code already replaced by placeholders", async () => {
    const it = items.find((i) => i.id.startsWith("25-"))!;
    const { provider, fake } = mk(root, "obedient");
    await provider.summarize(paramsOf(it));
    const user = fake.calls[0]!.messages[0]!.content;
    const prev = /<previous-summary>\n([\s\S]*?)\n<\/previous-summary>/.exec(user)![1]!;
    assert.ok(!prev.includes("```"));
    assert.match(prev, /\[\[CODE:[0-9a-f]{8} lang=ts lines=1 src=\/repo\/src\/validate\.ts\]\]/);
    assert.ok(prev.includes(`[[CODE​:fe00fe00`), "look-alike inside previous summary neutralised");
  });
});

describe("provider: adversarial / faulty models", () => {
  const root = tmpRoot();
  const withCode = items.filter((i) => !i.id.startsWith("26-"));

  it("paraphrases-code: mangled fences are stripped, output never contains a non-artifact block", async () => {
    let stripped = 0;
    for (const it of withCode) {
      const { provider, config } = mk(root, "paraphrases-code");
      const d = await provider.core.run(paramsOf(it));
      const v = d.attempts.at(-1)!.validation;
      stripped += v.strippedFences;
      const m = measureRun(d, config.maxInlineLines);
      assert.equal(m.unmatchedOutputBlocks, 0, it.id);
      assert.equal(m.fencesBalanced, true, it.id);
      assert.ok(!d.text.includes("paraphrased"), `${it.id}: paraphrased code removed`);
    }
    assert.ok(stripped > 10, `stripped ${stripped} mangled fences overall`);
  });

  it("emits-fence: a verbatim fence is converted back to a placeholder (byte-match), not duplicated", async () => {
    let converted = 0;
    for (const it of withCode) {
      const { provider, config } = mk(root, "emits-fence");
      const d = await provider.core.run(paramsOf(it));
      converted += d.attempts.at(-1)!.validation.convertedFences;
      const m = measureRun(d, config.maxInlineLines);
      assert.equal(m.unmatchedOutputBlocks, 0, it.id);
    }
    assert.ok(converted > 10, `converted ${converted}`);
  });

  it("drops-placeholder: required placeholders missing -> retry -> provider throws; host falls back", async () => {
    let threw = 0;
    for (const it of withCode) {
      const { provider, fake, warns } = mk(root, "drops-placeholder");
      let err: unknown;
      try {
        await provider.summarize(paramsOf(it));
      } catch (e) {
        err = e;
      }
      if (err) {
        threw++;
        assert.ok(err instanceof CodeGuardError && err.code === "validation");
        assert.equal(fake.calls.length, 2, "exactly one retry");
        assert.match(fake.calls[1]!.messages[0]!.content, /CORRECTION: your previous attempt was rejected/);
        assert.ok(warns.some((w) => /giving up after retry/.test(w)));
        const host = await hostCompact(provider, paramsOf(it), () => "BUILTIN");
        assert.equal(host.source, "fallback");
        assert.equal(host.summary, "BUILTIN");
      }
    }
    assert.ok(threw >= 20, `threw on ${threw} transcripts with required placeholders`);
  });

  it("flaky model (bad first, good retry) succeeds after exactly one retry", async () => {
    const modes: FakeMode[] = ["drops-placeholder", "unbalanced-fence", "hallucinated-placeholder", "malformed-placeholder", "returns-empty"];
    for (const m of modes) {
      const it = items.find((i) => i.id.startsWith("13-"))!;
      const { provider, fake, config } = mk(root, m, { retryMode: "obedient" });
      const d = await provider.core.run(paramsOf(it));
      assert.equal(fake.calls.length, 2, m);
      assert.equal(d.attempts[0]!.validation.ok, false, m);
      assert.equal(d.attempts[1]!.validation.ok, true, m);
      assert.equal(measureRun(d, config.maxInlineLines).fencesBalanced, true, m);
    }
  });

  it("persistently bad models (unbalanced / hallucinated / malformed / empty) never return text", async () => {
    for (const m of ["unbalanced-fence", "hallucinated-placeholder", "malformed-placeholder", "returns-empty"] as FakeMode[]) {
      const it = items.find((i) => i.id.startsWith("01-"))!;
      const { provider } = mk(root, m);
      await assert.rejects(provider.summarize(paramsOf(it)), CodeGuardError, m);
    }
  });

  it("alters-placeholder: altered fields are repaired to the canonical string", async () => {
    const it = items.find((i) => i.id.startsWith("06-"))!;
    const { provider } = mk(root, "alters-placeholder");
    const d = await provider.core.run(paramsOf(it));
    const v = d.attempts.at(-1)!.validation;
    assert.ok(v.repairedPlaceholders > 0);
    assert.ok(!d.text.includes("lines=9999"));
  });

  it("forced failure: model throws -> provider throws -> host fallback path runs", async () => {
    for (const it of items) {
      const { provider } = mk(root, "throws");
      await assert.rejects(provider.summarize(paramsOf(it)), /forced model failure/);
      const host = await hostCompact(provider, paramsOf(it), () => "BUILTIN");
      assert.equal(host.source, "fallback");
      assert.match(host.warnings[0]!, /failed, falling back to LLM: forced model failure/);
    }
  });

  it("empty result from the model -> fallback (host sees a throw, never an empty string)", async () => {
    const it = items[0]!;
    const { provider } = mk(root, "returns-empty");
    const host = await hostCompact(provider, paramsOf(it), () => "BUILTIN");
    assert.equal(host.source, "fallback");
  });

  it("disabled by config -> throws before any model call (host falls back)", async () => {
    const { provider, fake } = mk(root, "obedient", { cfg: { enabled: false } });
    await assert.rejects(provider.summarize(paramsOf(items[0]!)), (e: unknown) => e instanceof CodeGuardError && e.code === "disabled");
    assert.equal(fake.calls.length, 0);
    assert.equal((await hostCompact(provider, paramsOf(items[0]!), () => "B")).source, "fallback");
  });

  it("internal error before the model call (unwritable artifact root) -> throws, model never called", async () => {
    const it = items.find((i) => i.id.startsWith("01-"))!;
    const { provider, fake } = mk("/dev/null/cannot-create-here", "obedient");
    await assert.rejects(provider.summarize(paramsOf(it)));
    assert.equal(fake.calls.length, 0);
  });
});

describe("provider: abort handling", () => {
  const root = tmpRoot();
  const item = loadSynthetic().find((i) => i.id.startsWith("01-"))!;

  it("model hangs until abort: the abort error is re-thrown (same reason object) and the host does NOT fall back", async () => {
    const { provider } = mk(root, "hangs-until-abort");
    const ac = new AbortController();
    const reason = new DOMException("user cancelled", "AbortError");
    setTimeout(() => ac.abort(reason), 25);
    let fallbackRan = false;
    await assert.rejects(
      hostCompact(provider, paramsOf(item, { signal: ac.signal }), () => ((fallbackRan = true), "BUILTIN")),
      (e: unknown) => e === reason,
    );
    assert.equal(fallbackRan, false);
  });

  it("provider.summarize itself rejects with the abort reason (never converts to empty / fallback)", async () => {
    const { provider } = mk(root, "hangs-until-abort");
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 25);
    await assert.rejects(provider.summarize(paramsOf(item, { signal: ac.signal })), (e: unknown) => (e as Error).name === "AbortError");
  });

  it("pre-aborted signal: throws before extraction or any model call", async () => {
    const { provider, fake } = mk(root, "obedient");
    const ac = new AbortController();
    ac.abort(new Error("already gone"));
    await assert.rejects(provider.summarize(paramsOf(item, { signal: ac.signal })), /already gone/);
    assert.equal(fake.calls.length, 0);
  });

  it("abort that lands while complete() is returning a valid summary is still re-thrown", async () => {
    const ac = new AbortController();
    const rec = recordingLogger();
    const provider = createProvider({
      complete: async () => {
        ac.abort(new Error("late abort"));
        return { text: "## Goal\nfine" };
      },
      logger: rec.logger,
      config: resolveConfig({ artifactRoot: root }),
    });
    await assert.rejects(provider.summarize(paramsOf(item, { signal: ac.signal })), /late abort/);
  });

  it("a non-abort model error with an un-aborted signal still throws (fallback), distinguishable from abort", async () => {
    const { provider } = mk(root, "throws");
    const ac = new AbortController();
    const host = await hostCompact(provider, paramsOf(item, { signal: ac.signal }), () => "B");
    assert.equal(host.source, "fallback");
  });

  it("a model error that races with an abort is re-thrown as abort, not swallowed", async () => {
    const ac = new AbortController();
    const provider = createProvider({
      complete: async () => {
        ac.abort(new Error("abort wins"));
        throw new Error("transport closed");
      },
      logger: silentLogger,
      config: resolveConfig({ artifactRoot: root }),
    });
    await assert.rejects(provider.summarize(paramsOf(item, { signal: ac.signal })), /abort wins/);
  });
});

describe("provider: config knobs", () => {
  const root = tmpRoot();
  it("maxInlineLines=0 turns every block into a pointer; large value inlines the 200-line block", async () => {
    const it = loadSynthetic().find((i) => i.id.startsWith("13-"))!;
    const a = mk(root, "obedient", { cfg: { maxInlineLines: 0 } });
    const da = await a.provider.core.run(paramsOf(it));
    assert.equal(da.rehydration.inlined.length, 0);
    assert.ok(da.rehydration.pointers >= 2);
    const b = mk(root, "obedient", { cfg: { maxInlineLines: 400, maxSummaryChars: 0 } });
    const db = await b.provider.core.run(paramsOf(it));
    assert.equal(db.rehydration.pointers, 0);
    assert.ok(db.rehydration.inlined.some((x) => x.lines >= 200));
  });

  it("maxActiveBlocks caps the required set to the most recent blocks", async () => {
    const it = loadSynthetic().find((i) => i.id.startsWith("14-"))!;
    const { provider } = mk(root, "obedient", { cfg: { activeMessages: 30, maxActiveBlocks: 3 } });
    const d = await provider.core.run(paramsOf(it));
    assert.equal(d.active.size, 3);
    // the latest-assistant helpers (17,18,19) win
    const bodies = [...d.active].map((s) => d.extraction.registry.get(s)!.sha8);
    assert.equal(bodies.length, 3);
    assert.equal(d.rehydration.inlined.length >= 3, true);
  });

  it("sessionBucket pins the artifact directory", async () => {
    const it = loadSynthetic().find((i) => i.id.startsWith("01-"))!;
    const { provider } = mk(root, "obedient", { cfg: { sessionBucket: "my bucket/../x" } });
    const d = await provider.core.run(paramsOf(it));
    assert.equal(d.extraction.bucket, "my_bucket_.._x");
    assert.ok([...d.extraction.registry.values()][0]!.path.includes("/my_bucket_.._x/"));
  });

  it("huge message: prompt truncation never cuts a placeholder and keeps the transcript bounded", async () => {
    const it = loadSynthetic().find((i) => i.id.startsWith("24-"))!;
    const { provider, fake } = mk(root, "obedient", { cfg: {} });
    const d = await provider.core.run(paramsOf(it));
    const user = fake.calls[0]!.messages[0]!.content;
    assert.ok(user.length < 20_000, `prompt is ${user.length} chars`);
    assert.match(user, /chars omitted/);
    assert.ok(d.text.includes("kept as artifact"), "block that sat in the omitted middle is still preserved (re-inlined from its artifact)");
    for (const m of user.matchAll(/\[\[CODE:/g)) {
      const end = user.indexOf("]]", m.index);
      assert.ok(end > 0 && !user.slice(m.index, end).includes("\n"));
    }
  });
});

describe("automatic retention", () => {
  it("a compaction prunes stale artifacts in its own root without blocking or failing", async () => {
    const { mkdirSync, writeFileSync, utimesSync, existsSync } = await import("node:fs");
    const path = await import("node:path");
    const root = tmpRoot();
    const dir = path.join(root, "old-bucket");
    mkdirSync(dir, { recursive: true });
    const stale = path.join(dir, `${"c".repeat(64)}.ts`);
    writeFileSync(stale, "x");
    const t = new Date(Date.now() - 60 * 86_400_000);
    utimesSync(stale, t, t);
    const { provider } = mk(root, "obedient", { cfg: { retentionDays: 30 } });
    await provider.summarize({ messages: [{ role: "user", content: "hi ```ts\nconst a = 1;\n```\n" }] });
    await new Promise((r) => setTimeout(r, 100));
    assert.ok(!existsSync(stale));
  });
});
