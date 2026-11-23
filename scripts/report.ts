/**
 * npm run report -> report.json + REPORT.md
 * Offline, deterministic (fake models only). Exits 1 if an acceptance criterion fails or the real corpus fails its secret scan.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync, readdirSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { readVerifiedArtifact, sha256Hex } from "../src/artifacts.ts";
import { resolveConfig } from "../src/config.ts";
import { bodyOf, parseFences } from "../src/fences.ts";
import { findPlaceholders } from "../src/placeholder.ts";
import { createProvider, type DetailedResult } from "../src/provider.ts";
import { buildPrompt, SYSTEM_PROMPT } from "../src/summarize.ts";
import { normalizeMessages, type ExtractionResult } from "../src/extract.ts";
import { CodeGuardError, type CompleteFn, type SummarizeParams } from "../src/types.ts";
import { makeFake, promptPlaceholders, type FakeMode } from "../test/support/fakeModels.ts";
import { loadAll, type CorpusItem } from "../test/support/corpus.ts";
import { hostCompact } from "../test/support/host.ts";
import { checkHostContract } from "../test/support/hostContract.ts";
import { measureRun } from "../test/support/invariants.ts";
import { scanForSecrets } from "./scrub.ts";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const root = mkdtempSync(path.join(os.tmpdir(), "code-guard-report-"));
const silent = { info() {}, warn() {}, error() {}, debug() {} };
const est = (chars: number) => Math.ceil(chars / 4); // char/4 token estimate (NOT a real tokenizer)

const items = loadAll();
const label = new Map<string, string>();
{
  let r = 0;
  for (const it of items) label.set(it.id, it.kind === "real" ? `real-${String(++r).padStart(2, "0")}` : it.id);
}
const params = (it: CorpusItem, extra: Partial<SummarizeParams> = {}): SummarizeParams => ({
  messages: it.messages,
  ...(it.previousSummary ? { previousSummary: it.previousSummary } : {}),
  ...extra,
});
function mk(mode: FakeMode, o: { retryMode?: FakeMode; keep?: "all" | "required"; cfg?: Record<string, unknown>; complete?: CompleteFn } = {}) {
  const fake = makeFake({ mode, artifactRoot: root, ...(o.retryMode ? { retryMode: o.retryMode } : {}), ...(o.keep ? { keep: o.keep } : {}) });
  const config = resolveConfig({ artifactRoot: root, ...(o.cfg ?? {}) });
  const provider = createProvider({ complete: o.complete ?? fake.complete, logger: silent, config });
  return { fake, provider, config };
}

interface Row {
  id: string;
  kind: string;
  messages: number;
  blocks: number;
  artifacts: number;
  active: number;
  inlined: number;
  pointers: number;
  balanced: boolean;
  sha_ok: string;
  unmatched_output_blocks: number;
  inline_correct: string;
  fence_len_ok: boolean;
  parser_roundtrip: boolean;
  prompt_chars_guard: number;
  prompt_chars_baseline: number;
  output_chars: number;
  final_chars: number;
}

// ---------------------------------------------------------------- 1. obedient run over whole corpus
const rows: Row[] = [];
const agg = {
  runs: 0, balancedRuns: 0, artifacts: 0, artifactsOk: 0, occurrences: 0, occurrencesOk: 0, unmatched: 0,
  inlinedExpected: 0, inlinedCorrect: 0, fenceLenBad: 0, parserBad: 0, bareLeft: 0, outputBlocks: 0,
};
const cost = { guard: { prompt: 0, out: 0, final: 0 }, guardRequired: { prompt: 0, out: 0, final: 0 }, baseline: { prompt: 0, out: 0 } };
const BASELINE_SYSTEM =
  "You are summarizing a conversation for context compaction. Produce a structured summary preserving user goals, decisions, constraints, identifiers, file paths, code that matters, and next steps. Output only the summary.";

function baselinePromptChars(it: CorpusItem, cfg: ReturnType<typeof resolveConfig>): number {
  // built-in style: same transcript renderer and truncation, but code stays inline (no extraction / placeholders)
  const messages = normalizeMessages(it.messages);
  const fakeEx = { messages, registry: new Map(), canonical: new Set(), occurrences: [], previousSummary: it.previousSummary } as unknown as ExtractionResult;
  const p = buildPrompt(fakeEx, {}, cfg, new Set());
  return BASELINE_SYSTEM.length + p.user.length;
}
function baselineOutputChars(it: CorpusItem, blocks: number): number {
  // scripted built-in-style summary: same skeleton as the obedient fake, one descriptive line per code block (no placeholder, no code)
  const skeleton = "## Goal\nContinue the assigned coding task using the compacted context.\n\n## Progress\n- Reviewed N code block(s).\n\n## Next steps\n- Continue from the latest user request.";
  return skeleton.length + blocks * "- a code block (lang, N lines) from <path> - referenced in the conversation.\n".length;
}

for (const it of items) {
  const a = mk("obedient");
  const d = await a.provider.core.run(params(it));
  const m = measureRun(d, a.config.maxInlineLines);
  agg.runs++;
  if (m.fencesBalanced) agg.balancedRuns++;
  agg.artifacts += m.artifactCount;
  agg.artifactsOk += m.artifactRoundTripOk;
  for (const o of d.extraction.occurrences) {
    agg.occurrences++;
    const meta = d.extraction.registry.get(o.sha8)!;
    if (sha256Hex(o.body) === meta.sha256 && sha256Hex(readFileSync(meta.path)) === meta.sha256) agg.occurrencesOk++;
  }
  agg.unmatched += m.unmatchedOutputBlocks;
  agg.outputBlocks += m.outputBlocks;
  agg.inlinedExpected += m.inlinedExpected;
  agg.inlinedCorrect += m.inlinedCorrect;
  if (!m.fenceLengthValid) agg.fenceLenBad++;
  if (!m.parserRoundTrip) agg.parserBad++;
  agg.bareLeft += m.leftoverBarePlaceholders;

  const att = d.attempts.at(-1)!;
  const guardPrompt = att.prompt.system.length + att.prompt.user.length;
  const basePrompt = baselinePromptChars(it, a.config);
  const baseOut = baselineOutputChars(it, d.extraction.occurrences.length);
  rows.push({
    id: label.get(it.id)!, kind: it.kind, messages: it.messages.length, blocks: d.extraction.occurrences.length,
    artifacts: m.artifactCount, active: d.active.size, inlined: d.rehydration.inlined.length, pointers: d.rehydration.pointers,
    balanced: m.fencesBalanced, sha_ok: `${m.artifactRoundTripOk}/${m.artifactCount}`, unmatched_output_blocks: m.unmatchedOutputBlocks,
    inline_correct: `${m.inlinedCorrect}/${m.inlinedExpected}`, fence_len_ok: m.fenceLengthValid, parser_roundtrip: m.parserRoundTrip,
    prompt_chars_guard: guardPrompt, prompt_chars_baseline: basePrompt, output_chars: att.rawOutput.length, final_chars: d.text.length,
  });
  cost.guard.prompt += guardPrompt; cost.guard.out += att.rawOutput.length; cost.guard.final += d.text.length;
  cost.baseline.prompt += basePrompt; cost.baseline.out += baseOut;

  const b = mk("obedient", { keep: "required" });
  const d2 = await b.provider.core.run(params(it));
  const att2 = d2.attempts.at(-1)!;
  cost.guardRequired.prompt += att2.prompt.system.length + att2.prompt.user.length;
  cost.guardRequired.out += att2.rawOutput.length;
  cost.guardRequired.final += d2.text.length;
}

// ---------------------------------------------------------------- 2. fault matrix
interface ModeRow { mode: string; runs: number; returned: number; threw: number; retried: number; strippedFences: number; convertedFences: number; repaired: number; unmatchedOutputBlocks: number; unbalancedOutputs: number; fallbackOk: number }
const modes: FakeMode[] = ["paraphrases-code", "emits-fence", "drops-placeholder", "throws", "returns-empty", "unbalanced-fence", "alters-placeholder", "hallucinated-placeholder", "malformed-placeholder"];
const modeRows: ModeRow[] = [];
for (const mode of modes) {
  const r: ModeRow = { mode, runs: 0, returned: 0, threw: 0, retried: 0, strippedFences: 0, convertedFences: 0, repaired: 0, unmatchedOutputBlocks: 0, unbalancedOutputs: 0, fallbackOk: 0 };
  for (const it of items) {
    r.runs++;
    const a = mk(mode);
    try {
      const d = await a.provider.core.run(params(it));
      r.returned++;
      if (d.attempts.length > 1) r.retried++;
      const v = d.attempts.at(-1)!.validation;
      r.strippedFences += v.strippedFences; r.convertedFences += v.convertedFences; r.repaired += v.repairedPlaceholders;
      const m = measureRun(d, a.config.maxInlineLines);
      r.unmatchedOutputBlocks += m.unmatchedOutputBlocks;
      if (!m.fencesBalanced) r.unbalancedOutputs++;
    } catch (e) {
      r.threw++;
      if (a.fake.calls.length > 1) r.retried++;
      const b = mk(mode);
      const host = await hostCompact(b.provider, params(it), () => "BUILTIN");
      if (host.source === "fallback" && host.summary === "BUILTIN") r.fallbackOk++;
      void e;
    }
  }
  modeRows.push(r);
}
// retry-then-succeed
const flaky = { runs: 0, recovered: 0 };
for (const m of ["drops-placeholder", "unbalanced-fence", "hallucinated-placeholder", "malformed-placeholder", "returns-empty"] as FakeMode[]) {
  for (const it of items.filter((i) => i.kind === "synthetic").slice(0, 6)) {
    flaky.runs++;
    const a = mk(m, { retryMode: "obedient" });
    try { const d = await a.provider.core.run(params(it)); if (d.attempts.length === 2 && d.attempts[1]!.validation.ok) flaky.recovered++; } catch { /* counts as not recovered */ }
  }
}

// ---------------------------------------------------------------- 3. forced failure => host fallback
const forced = { scenarios: 0, fellBack: 0, details: [] as string[] };
for (const it of items) {
  const scenarios: [string, ReturnType<typeof mk>][] = [
    ["model throws", mk("throws")],
    ["model returns empty", mk("returns-empty")],
    ["disabled", mk("obedient", { cfg: { enabled: false } })],
    // an unwritable root only matters when there is something to write (transcripts without fences legitimately succeed)
    ...((rows.find((r) => r.id === label.get(it.id))?.blocks ?? 0) > 0 ? ([["artifact root unwritable", mk("obedient", { cfg: { artifactRoot: "/dev/null/nope" } })]] as [string, ReturnType<typeof mk>][]) : []),
  ];
  for (const [name, a] of scenarios) {
    forced.scenarios++;
    const host = await hostCompact(a.provider, params(it), () => "BUILTIN");
    if (host.source === "fallback" && host.summary === "BUILTIN" && host.warnings.length === 1) forced.fellBack++;
    else forced.details.push(`${it.id}: ${name} did not fall back`);
  }
}

// ---------------------------------------------------------------- 4. abort re-thrown
const abort = { scenarios: 0, rethrown: 0, fallbackRanWrongly: 0, details: [] as string[] };
for (const it of items) {
  // (a) model hangs until abort
  {
    abort.scenarios++;
    const a = mk("hangs-until-abort");
    const ac = new AbortController();
    const reason = new DOMException("cancelled", "AbortError");
    setTimeout(() => ac.abort(reason), 5);
    let ran = false;
    try { await hostCompact(a.provider, params(it, { signal: ac.signal }), () => ((ran = true), "BUILTIN")); abort.details.push(`${it.id}: hang did not throw`); }
    catch (e) { if (e === reason) abort.rethrown++; else abort.details.push(`${it.id}: wrong error`); }
    if (ran) abort.fallbackRanWrongly++;
  }
  // (b) pre-aborted
  {
    abort.scenarios++;
    const a = mk("obedient");
    const ac = new AbortController(); const reason = new Error("pre"); ac.abort(reason);
    try { await a.provider.summarize(params(it, { signal: ac.signal })); } catch (e) { if (e === reason && a.fake.calls.length === 0) abort.rethrown++; }
  }
  // (c) abort lands during a successful completion
  {
    abort.scenarios++;
    const ac = new AbortController(); const reason = new Error("late");
    const a = mk("obedient", { complete: async () => { ac.abort(reason); return { text: "## Goal\nfine" }; } });
    try { await a.provider.summarize(params(it, { signal: ac.signal })); } catch (e) { if (e === reason) abort.rethrown++; }
  }
  // (d) model error racing with abort
  {
    abort.scenarios++;
    const ac = new AbortController(); const reason = new Error("race");
    const a = mk("obedient", { complete: async () => { ac.abort(reason); throw new Error("transport closed"); } });
    try { await a.provider.summarize(params(it, { signal: ac.signal })); } catch (e) { if (e === reason) abort.rethrown++; }
  }
}

// ---------------------------------------------------------------- 5. end-to-end: agent acts from the compacted text alone
const e2e = { smallActive: 0, smallRecovered: 0, smallDemotedResolved: 0, largeActive: 0, largeResolved: 0, tampered: 0, tamperRejected: 0 };
for (const it of items) {
  const a = mk("obedient");
  const d = await a.provider.core.run(params(it));
  const present = new Map<string, number>(); // sha256 of inline fence bodies in the summary
  for (const s of parseFences(d.text)) { const h = sha256Hex(bodyOf(d.text, s)); present.set(h, (present.get(h) ?? 0) + 1); }
  const pointers = findPlaceholders(d.text).filter((p) => p.artifact && p.sha256);
  for (const sha8 of d.active) {
    const meta = d.extraction.registry.get(sha8)!;
    if (meta.lines <= a.config.maxInlineLines) {
      e2e.smallActive++;
      if (present.has(meta.sha256)) e2e.smallRecovered++;
      else {
        // demoted to a pointer by maxSummaryChars: still recoverable byte-exact through the verified artifact
        const p = pointers.find((x) => x.sha8 === sha8);
        if (p) {
          try { if (sha256Hex(await readVerifiedArtifact(p.artifact!, p.sha256!)) === meta.sha256) e2e.smallDemotedResolved++; } catch { /* unresolved */ }
        }
      }
    } else {
      e2e.largeActive++;
      const p = pointers.find((x) => x.sha8 === sha8);
      if (p) {
        try {
          const body = await readVerifiedArtifact(p.artifact!, p.sha256!);
          if (sha256Hex(body) === meta.sha256) e2e.largeResolved++;
        } catch { /* unresolved */ }
      }
    }
  }
  const any = pointers[0];
  if (any) {
    e2e.tampered++;
    const orig = readFileSync(any.artifact!);
    writeFileSync(any.artifact!, Buffer.concat([orig, Buffer.from("x")]));
    try { await readVerifiedArtifact(any.artifact!, any.sha256!); } catch { e2e.tamperRejected++; }
    writeFileSync(any.artifact!, orig);
  }
}

// same check with a tiny inline limit so most active blocks must be resolved through artifact pointers
const e2eLow = { activeBlocks: 0, resolved: 0 };
for (const it of items) {
  const a = mk("obedient", { cfg: { maxInlineLines: 3 } });
  const d = await a.provider.core.run(params(it));
  const present = new Set(parseFences(d.text).map((sp) => sha256Hex(bodyOf(d.text, sp))));
  const pointers = findPlaceholders(d.text).filter((p) => p.artifact && p.sha256);
  for (const sha8 of d.active) {
    const meta = d.extraction.registry.get(sha8)!;
    e2eLow.activeBlocks++;
    if (present.has(meta.sha256)) { e2eLow.resolved++; continue; }
    const p = pointers.find((x) => x.sha8 === sha8);
    if (p) {
      try { if (sha256Hex(await readVerifiedArtifact(p.artifact!, p.sha256!)) === meta.sha256) e2eLow.resolved++; } catch { /* unresolved */ }
    }
  }
}

// ---------------------------------------------------------------- 6. two-round compaction chain
const chain = { transcripts: 0, ok: 0, pointersCarried: 0, pointersTotal: 0 };
for (const it of items) {
  const k = Math.max(1, Math.floor(it.messages.length / 2));
  const a = mk("obedient");
  try {
    const r1 = await a.provider.core.run({ messages: it.messages.slice(0, k), ...(it.previousSummary ? { previousSummary: it.previousSummary } : {}) });
    const b = mk("obedient");
    const r2 = await b.provider.core.run({ messages: it.messages.slice(k), previousSummary: r1.text });
    const m = measureRun(r2, b.config.maxInlineLines);
    const ptr1 = findPlaceholders(r1.text).filter((p) => p.artifact);
    const ptr2 = new Set(findPlaceholders(r2.text).filter((p) => p.artifact).map((p) => p.sha256));
    const inline2 = new Set(parseFences(r2.text).map((s) => sha256Hex(bodyOf(r2.text, s))));
    chain.pointersTotal += ptr1.length;
    chain.pointersCarried += ptr1.filter((p) => ptr2.has(p.sha256) || inline2.has(p.sha256!)).length;
    chain.transcripts++;
    if (m.fencesBalanced && m.unmatchedOutputBlocks === 0 && m.artifactRoundTripOk === m.artifactCount) chain.ok++;
  } catch (e) { void e; chain.transcripts++; }
}

// ---------------------------------------------------------------- 7. host contract + environment
const contract = checkHostContract();
const realDir = path.join(REPO, "corpus/real");
let realFiles = 0; let realScanHits = 0;
if (existsSync(realDir)) {
  for (const f of readdirSync(realDir)) {
    if (!f.endsWith(".json")) continue;
    realFiles++;
    const j = JSON.stringify(JSON.parse(readFileSync(path.join(realDir, f), "utf8")));
    realScanHits += scanForSecrets(j.replace(/\\n/g, "\n").replace(/\\"/g, '"')).length;
  }
}
const testRun = spawnSync(process.execPath, ["--test", "test/**/*.test.ts"], { cwd: REPO, encoding: "utf8", env: { ...process.env, NODE_NO_WARNINGS: "1" } });
const num = (re: RegExp) => Number(re.exec(testRun.stdout)?.[1] ?? NaN);
const tests = { total: num(/ℹ tests (\d+)/), pass: num(/ℹ pass (\d+)/), fail: num(/ℹ fail (\d+)/), skipped: num(/ℹ skipped (\d+)/) };
const ocVersion = (() => { try { return JSON.parse(readFileSync("/home/versile/.npm-global/lib/node_modules/openclaw/package.json", "utf8")).version as string; } catch { return "unknown"; } })();

rmSync(root, { recursive: true, force: true });

// ---------------------------------------------------------------- assemble
const pct = (a: number, b: number) => (b === 0 ? 100 : Math.round((a / b) * 10000) / 100);
const synthetic = items.filter((i) => i.kind === "synthetic").length;
const real = items.filter((i) => i.kind === "real").length;
const totalBlocks = rows.reduce((a, r) => a + r.blocks, 0);
const realBlocks = rows.filter((r) => r.kind === "real").reduce((a, r) => a + r.blocks, 0);
const t = (n: number) => est(n);
const metrics = {
  corpus: { transcripts: items.length, synthetic, real, fencedBlocks: totalBlocks, realFencedBlocks: realBlocks, realMessages: items.filter((i) => i.kind === "real").reduce((a, i) => a + i.messages.length, 0) },
  fenceBalance: { passRatePct: pct(agg.balancedRuns, agg.runs), passed: agg.balancedRuns, runs: agg.runs },
  artifactShaRoundTrip: { ratePct: pct(agg.artifactsOk, agg.artifacts), ok: agg.artifactsOk, artifacts: agg.artifacts, occurrenceRatePct: pct(agg.occurrencesOk, agg.occurrences), occurrencesOk: agg.occurrencesOk, occurrences: agg.occurrences },
  outputBlocksNotMatchingArtifact: { obedientRun: agg.unmatched, outputBlocksChecked: agg.outputBlocks, acrossAllFaultModes: modeRows.reduce((a, r) => a + r.unmatchedOutputBlocks, 0) },
  rehydration: { inlinedBlocks: agg.inlinedExpected, inlinedBytesEqualArtifact: agg.inlinedCorrect, fenceLengthViolations: agg.fenceLenBad, parserRoundTripFailures: agg.parserBad, nonInlinedPlaceholdersWithoutPointer: agg.bareLeft },
  faultModes: modeRows,
  retryThenSucceed: flaky,
  forcedFailureFallback: { scenarios: forced.scenarios, fellBack: forced.fellBack, failures: forced.details },
  abort: { scenarios: abort.scenarios, rethrown: abort.rethrown, fallbackRanWrongly: abort.fallbackRanWrongly, failures: abort.details },
  endToEnd: e2e,
  endToEndPointerHeavy: { maxInlineLines: 3, ...e2eLow },
  twoRoundChain: chain,
  tokenCostEstimate: {
    method: "chars/4 on prompt+output; model outputs are SCRIPTED (obedient fake / baseline skeleton), not measured from a real model or tokenizer",
    codeGuardAllKept: { promptTokens: t(cost.guard.prompt), modelOutputTokens: t(cost.guard.out), llmCallTokens: t(cost.guard.prompt + cost.guard.out), storedSummaryTokens: t(cost.guard.final) },
    codeGuardRequiredOnly: { promptTokens: t(cost.guardRequired.prompt), modelOutputTokens: t(cost.guardRequired.out), llmCallTokens: t(cost.guardRequired.prompt + cost.guardRequired.out), storedSummaryTokens: t(cost.guardRequired.final) },
    builtInStyleBaseline: { promptTokens: t(cost.baseline.prompt), modelOutputTokens: t(cost.baseline.out), llmCallTokens: t(cost.baseline.prompt + cost.baseline.out) },
    llmCallDeltaVsBaselinePct: Math.round(((cost.guard.prompt + cost.guard.out - (cost.baseline.prompt + cost.baseline.out)) / (cost.baseline.prompt + cost.baseline.out)) * 1000) / 10,
  },
  hostContract: contract,
  realCorpusSecretScan: { files: realFiles, remainingHits: realScanHits },
  tests,
  environment: { node: process.version, openclaw: ocVersion },
};

const acceptance = {
  fenceBalance100: metrics.fenceBalance.passRatePct === 100,
  artifactSha100: metrics.artifactShaRoundTrip.ratePct === 100 && metrics.artifactShaRoundTrip.occurrenceRatePct === 100,
  zeroUnmatchedOutputBlocks: metrics.outputBlocksNotMatchingArtifact.obedientRun === 0 && metrics.outputBlocksNotMatchingArtifact.acrossAllFaultModes === 0,
  rehydrationCorrect: agg.inlinedCorrect === agg.inlinedExpected && agg.fenceLenBad === 0 && agg.parserBad === 0 && agg.bareLeft === 0,
  forcedFailureFallsBack: forced.fellBack === forced.scenarios,
  abortRethrown: abort.rethrown === abort.scenarios && abort.fallbackRanWrongly === 0,
  endToEnd: e2e.smallRecovered + e2e.smallDemotedResolved === e2e.smallActive && e2e.largeResolved === e2e.largeActive && e2e.tamperRejected === e2e.tampered && e2eLow.resolved === e2eLow.activeBlocks,
  chain: chain.ok === chain.transcripts && chain.pointersCarried === chain.pointersTotal,
  faultModesSafe: modeRows.every((r) => r.unbalancedOutputs === 0) && modeRows.filter((r) => ["throws", "returns-empty"].includes(r.mode)).every((r) => r.returned === 0 && r.fallbackOk === r.threw),
  hostContractVerified: contract.every((c) => c.ok === true || c.ok === "skipped"),
  realScanClean: realScanHits === 0,
  testsGreen: tests.fail === 0 && tests.pass > 0,
  corpusSize: items.length >= 20,
};
const allOk = Object.values(acceptance).every(Boolean);

writeFileSync(path.join(REPO, "report.json"), JSON.stringify({ generatedBy: "scripts/report.ts", deterministic: true, acceptance, allAcceptanceOk: allOk, metrics, perTranscript: rows }, null, 2) + "\n");

const md: string[] = [];
const ok = (b: boolean) => (b ? "PASS" : "**FAIL**");
md.push("# code-guard report", "", `Generated by \`npm run report\` (offline; fake models only). OpenClaw ${ocVersion}, node ${process.version}.`, "");
md.push(`**Overall: ${allOk ? "ALL ACCEPTANCE CRITERIA PASS" : "ACCEPTANCE FAILURE"}**`, "");
md.push("## Acceptance criteria", "", "| Criterion | Result | Value |", "|---|---|---|");
md.push(`| 100% balanced fences in output | ${ok(acceptance.fenceBalance100)} | ${metrics.fenceBalance.passed}/${metrics.fenceBalance.runs} runs (${metrics.fenceBalance.passRatePct}%) |`);
md.push(`| 100% artifact sha round-trip | ${ok(acceptance.artifactSha100)} | ${agg.artifactsOk}/${agg.artifacts} artifacts; ${agg.occurrencesOk}/${agg.occurrences} extracted occurrences |`);
md.push(`| 0 output code blocks not byte-matching an artifact | ${ok(acceptance.zeroUnmatchedOutputBlocks)} | obedient run: ${agg.unmatched} of ${agg.outputBlocks} blocks; all fault modes: ${metrics.outputBlocksNotMatchingArtifact.acrossAllFaultModes} |`);
md.push(`| Rehydration correct (bytes, fence length, parser round trip) | ${ok(acceptance.rehydrationCorrect)} | ${agg.inlinedCorrect}/${agg.inlinedExpected} inlined blocks byte-equal; ${agg.fenceLenBad} fence-length and ${agg.parserBad} re-parse failures |`);
md.push(`| Forced failure falls back | ${ok(acceptance.forcedFailureFallsBack)} | ${forced.fellBack}/${forced.scenarios} scenarios (model throws / empty / disabled / unwritable root) ended on the built-in path via the simulated host |`);
md.push(`| Abort re-thrown, never swallowed or converted to fallback | ${ok(acceptance.abortRethrown)} | ${abort.rethrown}/${abort.scenarios} scenarios re-threw the caller's abort reason; built-in fallback ran wrongly ${abort.fallbackRanWrongly}x |`);
md.push(`| End-to-end: agent acts on compacted text alone | ${ok(acceptance.endToEnd)} | small active blocks recovered byte-exact ${e2e.smallRecovered + e2e.smallDemotedResolved}/${e2e.smallActive} (${e2e.smallRecovered} inlined, ${e2e.smallDemotedResolved} demoted to a verified pointer by maxSummaryChars); large active blocks resolved via artifact path+sha ${e2e.largeResolved}/${e2e.largeActive}; tampered artifact rejected ${e2e.tamperRejected}/${e2e.tampered}; pointer-heavy config (maxInlineLines=3) ${e2eLow.resolved}/${e2eLow.activeBlocks} active blocks resolved |`);
md.push(`| Two-round compaction chain | ${ok(acceptance.chain)} | ${chain.ok}/${chain.transcripts} transcripts clean in round 2; ${chain.pointersCarried}/${chain.pointersTotal} round-1 pointers still resolvable |`);
md.push(`| Host contract vs installed dist | ${ok(acceptance.hostContractVerified)} | ${contract.map((c) => (c.ok === true ? "ok" : String(c.ok))).join(", ")} |`);
md.push(`| Real corpus secret scan | ${ok(acceptance.realScanClean)} | ${realFiles} files, ${realScanHits} remaining hits |`);
md.push(`| Test suite | ${ok(acceptance.testsGreen)} | ${tests.pass}/${tests.total} pass, ${tests.fail} fail, ${tests.skipped} skipped |`, "");

md.push("## Corpus", "", `- ${items.length} transcripts: **${synthetic} synthetic** (committed, \`corpus/synthetic\`) + **${real} real** (scrubbed copies, gitignored \`corpus/real\`).`);
md.push(`- ${totalBlocks} fenced blocks extracted in total (${realBlocks} from real transcripts, which hold ${metrics.corpus.realMessages} messages).`, "");

md.push("## Fault-injection matrix (fake model modes x whole corpus)", "", "| Mode | Runs | Returned text | Threw (-> host fallback) | Retried | Fences stripped | Fences converted | Placeholders repaired | Unmatched output blocks | Fallback verified |", "|---|---|---|---|---|---|---|---|---|---|");
md.push(`| obedient (reference, ${agg.runs} runs) | ${agg.runs} | ${agg.runs} | 0 | 0 | 0 | 0 | 0 | ${agg.unmatched} | n/a |`);
for (const r of modeRows) md.push(`| ${r.mode} | ${r.runs} | ${r.returned} | ${r.threw} | ${r.retried} | ${r.strippedFences} | ${r.convertedFences} | ${r.repaired} | ${r.unmatchedOutputBlocks} | ${r.fallbackOk}/${r.threw} |`);
md.push("", `Retry-then-succeed (bad first reply, good second): ${flaky.recovered}/${flaky.runs} recovered with exactly one retry. \`hangs-until-abort\` is covered in the abort row above (${abort.scenarios} abort scenarios across the corpus).`, "");
md.push("Notes: `drops-placeholder` only throws when the transcript has at least one *required* (active) placeholder; transcripts without code (or with nothing active) legitimately succeed. `paraphrases-code` / `emits-fence` succeed because the validator strips mismatching fences and converts byte-exact ones back to placeholders.", "");

const T = metrics.tokenCostEstimate;
md.push("## Token cost vs a built-in-style summary (ESTIMATE)", "", `Method: ${T.method}.`, "", "| | Prompt tokens | Model output tokens | LLM-call tokens | Stored summary tokens |", "|---|---|---|---|---|");
md.push(`| built-in style (code left inline) | ${T.builtInStyleBaseline.promptTokens} | ${T.builtInStyleBaseline.modelOutputTokens} | ${T.builtInStyleBaseline.llmCallTokens} | n/a (scripted baseline is code-free prose) |`);
md.push(`| code-guard, model keeps all placeholders | ${T.codeGuardAllKept.promptTokens} | ${T.codeGuardAllKept.modelOutputTokens} | ${T.codeGuardAllKept.llmCallTokens} | ${T.codeGuardAllKept.storedSummaryTokens} |`);
md.push(`| code-guard, model keeps only MUST-KEEP placeholders | ${T.codeGuardRequiredOnly.promptTokens} | ${T.codeGuardRequiredOnly.modelOutputTokens} | ${T.codeGuardRequiredOnly.llmCallTokens} | ${T.codeGuardRequiredOnly.storedSummaryTokens} |`, "");
const kindSum = (k: string, f: "prompt_chars_guard" | "prompt_chars_baseline") => rows.filter((r) => r.kind === k).reduce((a, r) => a + r[f], 0);
const kd = (k: string) => { const g = kindSum(k, "prompt_chars_guard"); const b = kindSum(k, "prompt_chars_baseline"); return b === 0 ? "n/a" : `${Math.round(((g - b) / b) * 1000) / 10}% (${t(g)} vs ${t(b)} tokens)`; };
md.push(`LLM-call delta vs baseline (all-kept scenario): **${T.llmCallDeltaVsBaselinePct}%** (positive = code-guard costs more). Prompt-only delta: synthetic ${kd("synthetic")}, real ${kd("real")}.`, "");
md.push("Reading this honestly: code-guard does **not** reduce LLM-call cost on this corpus; it is roughly cost-neutral on real transcripts and more expensive on the tiny synthetic ones, where its fixed ~2k-char rules prompt, the MUST-KEEP list and ~100-char placeholders outweigh the small code blocks they replace. Savings appear only when blocks are large compared with the placeholder (see 13-large-and-small: 2585 vs 8980 prompt chars) or when the summarizer would otherwise have to carry code in its output. The stored summary is larger than a code-free summary because active small blocks are re-inlined verbatim; that is the intended trade for exact, editable bytes. The baseline's output side is a synthetic code-free skeleton (a lower bound on a real built-in summary); the code-guard output side assumes a model that lists every visible placeholder (an upper bound; the MUST-KEEP-only row is the lower bound). Treat the numbers as indicative only.", "");

md.push("## Per-transcript results (obedient model)", "", "| Transcript | Msgs | Blocks | Artifacts | Active | Inlined | Pointers | Balanced | sha ok | Unmatched out | Inline bytes ok | Prompt chars (guard / baseline) |", "|---|---|---|---|---|---|---|---|---|---|---|---|");
for (const r of rows) md.push(`| ${r.id} | ${r.messages} | ${r.blocks} | ${r.artifacts} | ${r.active} | ${r.inlined} | ${r.pointers} | ${r.balanced ? "yes" : "NO"} | ${r.sha_ok} | ${r.unmatched_output_blocks} | ${r.inline_correct} | ${r.prompt_chars_guard} / ${r.prompt_chars_baseline} |`);
md.push("");

md.push("## Host contract (installed openclaw dist, static checks)", "");
for (const c of contract) md.push(`- ${c.ok === true ? "[x]" : c.ok === "skipped" ? "[ ] (skipped)" : "[ ] **FAILED**"} ${c.name}`);
md.push("", "## What is verified and what is not (read this)", "");
md.push(
  "**Verified here (offline, deterministic):** the fence parser and the extract/validate/rehydrate pipeline on the corpus above; byte-exact artifact round trips; fallback and abort behaviour of the provider as seen by a simulated host try/catch that mirrors the installed dist; the plugin entry registers through the real `definePluginEntry` and routes completions through a fake `api.runtime.llm.complete`.",
  "",
  "**NOT verified:**",
  "- Behaviour with a **real LLM**. All model behaviour is scripted. How often a real model copies placeholders exactly, or ignores the no-fence rule, is unmeasured; the validator/retry/fallback exist precisely because that is unknown. Expect some real-world fallbacks to the built-in summarizer.",
  "- **Loading in a live Gateway.** The plugin was never installed, enabled or run inside OpenClaw (forbidden by the task). Manifest fields, `activation.onStartup`, config schema acceptance and `api.runtime.llm.complete` permissions for an installed plugin are checked against docs/dist text only. In particular the docs do not list a `contracts.compactionProviders` manifest key, so none is declared; if the host later requires one, registration would be rejected.",
  "- **Token numbers** are chars/4 estimates over scripted outputs, not tokenizer or billing figures.",
  "- The host **post-processes provider output** (`reconcileRequestSelection`, `finalizeSummaryText`, summary budget fitting, preserved-turn suffix). Those steps could truncate a summary, including an inlined fence, and were not simulated; a cut inside an inlined code block would break balance after our validation. Keeping `maxInlineLines` small limits exposure.",
  "- **Raw (unfenced) code** is not protected: tool results that return plain file contents, and code in toolCall arguments, are passed to the summarizer as ordinary text (arguments are truncated in the prompt). Fences inside **block quotes** are not extracted. Only fenced blocks are covered, per the SPEC.",
  "- Only blocks of the **last N messages / latest user request / recent toolCalls** are guaranteed to survive; older blocks are pointers whose artifacts live under `artifactRoot` and are never garbage-collected by this plugin.",
  "- The artifact bucket is derived heuristically because the provider is not told the session key (see README).",
  "",
  "**Real corpus:** scrubbed copies of windows (36 messages each) of engineering-agent transcripts read read-only from `~/.openclaw/agents/*/agent/openclaw-agent.sqlite` (the SPEC's `~/AtlasVault/.openclaw/agents` path does not exist here). Scrubbing is regex plus an entropy heuristic with an independent scan; it is best-effort, not a proof that no private content remains, which is why `corpus/real/` is gitignored and must never be committed or shared. Thinking text, images and provider metadata were dropped. Because opaque identifiers are redacted by an entropy rule, some benign IDs were replaced too.",
  "",
);
writeFileSync(path.join(REPO, "REPORT.md"), md.join("\n") + "\n");
console.log(`report.json + REPORT.md written. acceptance: ${allOk ? "ALL PASS" : "FAILURES: " + Object.entries(acceptance).filter(([, v]) => !v).map(([k]) => k).join(", ")}`);
process.exit(allOk ? 0 : 1);
