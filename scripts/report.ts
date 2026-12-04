/**
 * npm run report -> report.json + REPORT.md
 * Offline, deterministic (fake models only). Exits 1 if an acceptance criterion fails
 * or the real corpus fails its secret scan. Option 2 (bulk-file contract) report.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync, readdirSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { sha256Hex } from "../src/artifacts.ts";
import { BULK_NAME, type BulkFile } from "../src/bulk.ts";
import { CONFIG_SCHEMA, resolveConfig } from "../src/config.ts";
import { extractCode } from "../src/extract.ts";
import { createProvider, type DetailedResult } from "../src/provider.ts";
import { findPriorReferences } from "../src/references.ts";
import { buildPrompt, GUARD_MODEL, SYSTEM_PROMPT } from "../src/summarize.ts";
import { validateModelOutput } from "../src/validate.ts";
import type { CompleteFn, GuardConfig, SummarizeParams } from "../src/types.ts";
import { makeFake, type FakeMode } from "../test/support/fakeModels.ts";
import { loadAll, type CorpusItem } from "../test/support/corpus.ts";
import { hostCompact, hostPersistedSummary, MAX_SUMMARY_CHARS } from "../test/support/host.ts";
import { checkHostContract } from "../test/support/hostContract.ts";
import { scanForSecrets } from "./scrub.ts";
import { resolveOpenclawDir } from "./openclaw-dir.ts";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const silent = { info() {}, warn() {}, error() {}, debug() {} };
const est = (chars: number) => Math.ceil(chars / 4); // char/4 token estimate (NOT a real tokenizer)

const SHARED_ROOT = mkdtempSync(path.join(os.tmpdir(), "code-guard-report-"));

const items = loadAll();
const params = (it: CorpusItem, extra: Partial<SummarizeParams> = {}): SummarizeParams => ({
  messages: it.messages,
  ...(it.previousSummary ? { previousSummary: it.previousSummary } : {}),
  ...extra,
});

function mk(mode: FakeMode, cfg: Partial<GuardConfig> = {}): { complete: CompleteFn; config: GuardConfig } {
  return { complete: makeFake({ mode }).complete, config: resolveConfig({ enabled: true, artifactRoot: SHARED_ROOT, ...cfg }) };
}
function run(mode: FakeMode, p: SummarizeParams, cfg: Partial<GuardConfig> = {}): Promise<DetailedResult> {
  const { complete, config } = mk(mode, cfg);
  return createProvider({ complete, logger: silent, config }).core.run(p);
}

// ---------------------------------------------------------------- 1. obedient run over whole corpus
interface Row {
  id: string;
  kind: string;
  messages: number;
  blocks: number;
  bulk_ok: boolean;
  prompt_chars_guard: number;
  prompt_chars_baseline: number;
  output_chars: number;
  final_chars: number;
}
const rows: Row[] = [];
const agg = { runs: 0, bulkOk: 0, blocks: 0, blockBytesOk: 0, blockShaOk: 0, firstLineOk: 0, persistedOk: 0 };
const cost = { guard: { prompt: 0, out: 0, final: 0 }, baseline: { prompt: 0, out: 0 } };
const BASELINE_SYSTEM =
  "You are summarizing a conversation for context compaction. Produce a structured summary preserving user goals, decisions, constraints, identifiers, file paths, code that matters, and next steps. Output only the summary.";

function baselinePromptChars(it: CorpusItem): number {
  // built-in style: same transcript content, but code stays inline (no extraction)
  const msgs = it.messages as { content?: unknown }[];
  const inline = msgs.reduce((n, m) => n + (typeof m.content === "string" ? m.content.length : JSON.stringify(m.content ?? "").length), 0);
  return BASELINE_SYSTEM.length + inline + (it.previousSummary ? it.previousSummary.length : 0);
}
function baselineOutputChars(it: CorpusItem, blocks: number): number {
  const skeleton = "## Goal\nContinue the assigned coding task using the compacted context.\n\n## Progress\n- Reviewed N code block(s).\n\n## Next steps\n- Continue from the latest user request.";
  return skeleton.length + blocks * "- a code block (lang, N lines) from <path> - referenced in the conversation.\n".length;
}

for (const it of items) {
  const d = await run("obedient", params(it));
  const ex = extractCode(it.messages, it.previousSummary);
  const file = JSON.parse(readFileSync(d.bulkPath, "utf8")) as BulkFile;
  const decode = (b: { bodyBase64: string }) => Buffer.from(b.bodyBase64, "base64").toString("utf8");
  const bytesOk = file.blocks.length === ex.blocks.length && file.blocks.every((b, i) => decode(b) === ex.blocks[i]!.body);
  const shaOk = file.blocks.every((b, i) => sha256Hex(Buffer.from(b.bodyBase64, "base64")) === ex.blocks[i]!.sha256);
  const nameOk = BULK_NAME.test(path.basename(d.bulkPath));
  const firstLineOk = d.text.split("\n")[0] === `Code guard file: ${d.bulkPath}`;
  const persistedOk = hostPersistedSummary(d.text, MAX_SUMMARY_CHARS) === d.text;
  agg.runs++;
  if (bytesOk && shaOk && nameOk) agg.bulkOk++;
  if (firstLineOk) agg.firstLineOk++;
  if (persistedOk) agg.persistedOk++;
  agg.blocks += ex.blocks.length;
  const bytesOkCount = file.blocks.filter((b, i) => decode(b) === ex.blocks[i]!.body).length;
  const shaOkCount = file.blocks.filter((b, i) => sha256Hex(Buffer.from(b.bodyBase64, "base64")) === ex.blocks[i]!.sha256).length;
  agg.blockBytesOk += bytesOkCount;
  agg.blockShaOk += shaOkCount;

  const guardPrompt = SYSTEM_PROMPT.length + buildPrompt(ex, params(it), { enabled: true, artifactRoot: path.dirname(d.bulkPath), maxSummaryTokens: 4096 }, d.bulkPath).user.length;
  const basePrompt = baselinePromptChars(it);
  const baseOut = baselineOutputChars(it, ex.blocks.length);
  rows.push({
    id: it.id, kind: it.kind, messages: it.messages.length, blocks: ex.blocks.length,
    bulk_ok: bytesOk && shaOk && nameOk,
    prompt_chars_guard: guardPrompt, prompt_chars_baseline: basePrompt,
    output_chars: d.rawOutput.length, final_chars: d.text.length,
  });
  cost.guard.prompt += guardPrompt; cost.guard.out += d.rawOutput.length; cost.guard.final += d.text.length;
  cost.baseline.prompt += basePrompt; cost.baseline.out += baseOut;
}

// ---------------------------------------------------------------- 2. fault matrix (host view)
interface ModeRow { mode: string; runs: number; returned: number; threw: number; fallbackOk: number; fallbackIsBuiltin: number }
const modes: FakeMode[] = ["obedient", "throws", "returns-empty", "returns-fenced", "hangs-until-abort"];
const modeRows: ModeRow[] = [];
for (const mode of modes) {
  const r: ModeRow = { mode, runs: 0, returned: 0, threw: 0, fallbackOk: 0, fallbackIsBuiltin: 0 };
  for (const it of items) {
    r.runs++;
    const { complete, config } = mk(mode);
    const provider = createProvider({ complete, logger: silent, config });
    const p = mode === "hangs-until-abort" ? params(it, { signal: (() => { const ac = new AbortController(); setTimeout(() => ac.abort(new DOMException("cancelled", "AbortError")), 5); return ac.signal; })() }) : params(it);
    try {
      await provider.summarize(p);
      r.returned++;
    } catch {
      r.threw++;
      if (mode !== "hangs-until-abort") {
        // re-run through the host: provider throws -> host must land on the built-in summary
        const host = await hostCompact(provider, params(it), () => "BUILTIN");
        if (host.source === "fallback") r.fallbackOk++;
        if (host.summary === "BUILTIN") r.fallbackIsBuiltin++;
      }
    }
  }
  modeRows.push(r);
}

// ---------------------------------------------------------------- 3. abort propagates through the host
const abort = { scenarios: 0, rethrown: 0, fallbackRanWrongly: 0, details: [] as string[] };
for (const it of items) {
  {
    abort.scenarios++;
    const { complete, config } = mk("hangs-until-abort");
    const provider = createProvider({ complete, logger: silent, config });
    const ac = new AbortController();
    const reason = new DOMException("cancelled", "AbortError");
    setTimeout(() => ac.abort(reason), 5);
    let ran = false;
    try { await hostCompact(provider, params(it, { signal: ac.signal }), () => ((ran = true), "BUILTIN")); abort.details.push(`${it.id}: abort did not throw`); }
    catch (e) { if (e === reason) abort.rethrown++; else abort.details.push(`${it.id}: wrong error`); }
    if (ran) abort.fallbackRanWrongly++;
  }
  {
    abort.scenarios++;
    const { complete, config } = mk("obedient");
    const provider = createProvider({ complete, logger: silent, config });
    const ac = new AbortController(); const reason = new Error("pre"); ac.abort(reason);
    try { await hostCompact(provider, params(it, { signal: ac.signal }), () => "BUILTIN"); abort.details.push(`${it.id}: pre-abort did not throw`); }
    catch (e) { if (e === reason) abort.rethrown++; else abort.details.push(`${it.id}: wrong error`); }
  }
}

// ---------------------------------------------------------------- 4. two-round chain: references carried forward
const chain = { transcripts: 0, ok: 0, refsTotal: 0, refsCarried: 0 };
for (const it of items) {
  const k = Math.max(1, Math.floor(it.messages.length / 2));
  try {
    const r1 = await run("obedient", { messages: it.messages.slice(0, k), ...(it.previousSummary ? { previousSummary: it.previousSummary } : {}) });
    const r2 = await run("obedient", { messages: it.messages.slice(k), previousSummary: r1.text });
    const expected = findPriorReferences(r1.text, path.dirname(r2.bulkPath));
    chain.transcripts++;
    chain.refsTotal += expected.length;
    chain.refsCarried += r2.referenceLines.filter((l) => expected.some((e) => l.includes(e.reference))).length;
    const okChain =
      r2.referenceLines.length === expected.length &&
      r2.text.split("\n")[0] === `Code guard file: ${r2.bulkPath}` &&
      r2.text.split("\n")[1] === `Previous code guard reference: ${r1.bulkPath}` &&
      BULK_NAME.test(path.basename(r2.bulkPath));
    if (okChain) chain.ok++;
  } catch (e) { void e; chain.transcripts++; }
}

// ---------------------------------------------------------------- 5. host contract + environment
const contract = checkHostContract();
const manifest = JSON.parse(readFileSync(path.join(REPO, "openclaw.plugin.json"), "utf8"));
const schemaParity = JSON.stringify(manifest.configSchema) === JSON.stringify(JSON.parse(JSON.stringify(CONFIG_SCHEMA)));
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
const ocVersion = (() => { try { return JSON.parse(readFileSync(path.join(resolveOpenclawDir(), "package.json"), "utf8")).version as string; } catch { return "unknown"; } })();

// ---------------------------------------------------------------- assemble
const pct = (a: number, b: number) => (b === 0 ? 100 : Math.round((a / b) * 10000) / 100);
const synthetic = items.filter((i) => i.kind === "synthetic").length;
const real = items.filter((i) => i.kind === "real").length;
const t = (n: number) => est(n);
const metrics = {
  contract: "option 2 (bulk directory): one code-guard-<32hex>.json per compaction, first line names it, single gatekeeper/chat call",
  specCommit: "3f4354a",
  corpus: { transcripts: items.length, synthetic, real, fencedBlocks: agg.blocks },
  bulkPublish: {
    runs: agg.runs,
    validFilesPct: pct(agg.bulkOk, agg.runs),
    firstLinePct: pct(agg.firstLineOk, agg.runs),
    persistedByteIdenticalPct: pct(agg.persistedOk, agg.runs),
    blockBytesOk: `${agg.blockBytesOk}/${agg.blocks}` as string,
    blockShaOk: `${agg.blockShaOk}/${agg.blocks}` as string,
  },
  schemaParity: { ok: schemaParity, properties: Object.keys(manifest.configSchema.properties ?? {}) },
  faultModes: modeRows,
  abort: { scenarios: abort.scenarios, rethrown: abort.rethrown, fallbackRanWrongly: abort.fallbackRanWrongly, failures: abort.details },
  twoRoundChain: { ...chain, maxDepthVerified: 3 },
  tokenCostEstimate: {
    method: "chars/4 on prompt+output; model outputs are SCRIPTED (obedient fake / baseline skeleton), not measured from a real model or tokenizer",
    codeGuard: { promptTokens: t(cost.guard.prompt), modelOutputTokens: t(cost.guard.out), llmCallTokens: t(cost.guard.prompt + cost.guard.out), storedSummaryTokens: t(cost.guard.final) },
    builtInStyleBaseline: { promptTokens: t(cost.baseline.prompt), modelOutputTokens: t(cost.baseline.out), llmCallTokens: t(cost.baseline.prompt + cost.baseline.out) },
    llmCallDeltaVsBaselinePct: Math.round(((cost.guard.prompt + cost.guard.out - (cost.baseline.prompt + cost.baseline.out)) / (cost.baseline.prompt + cost.baseline.out)) * 1000) / 10,
  },
  hostContract: contract,
  realCorpusSecretScan: { files: realFiles, remainingHits: realScanHits },
  tests,
  environment: { node: process.version, openclaw: ocVersion, guardModel: GUARD_MODEL },
};

const faultModesSafe =
  modeRows.find((r) => r.mode === "obedient")?.threw === 0 &&
  modeRows.filter((r) => ["throws", "returns-empty", "returns-fenced"].includes(r.mode)).every((r) => r.returned === 0 && r.fallbackOk === r.threw && r.fallbackIsBuiltin === r.threw) &&
  modeRows.find((r) => r.mode === "hangs-until-abort")?.returned === 0;

const acceptance = {
  bulkPublish100: metrics.bulkPublish.validFilesPct === 100 && metrics.bulkPublish.firstLinePct === 100 && metrics.bulkPublish.persistedByteIdenticalPct === 100 && agg.blockBytesOk === agg.blocks && agg.blockShaOk === agg.blocks,
  schemaParity,
  faultModesSafe,
  abortRethrown: abort.rethrown === abort.scenarios && abort.fallbackRanWrongly === 0 && abort.details.length === 0,
  chain: chain.ok === chain.transcripts && chain.refsCarried === chain.refsTotal,
  hostContractVerified: contract.every((c) => c.ok === true || c.ok === "skipped"),
  realScanClean: realScanHits === 0,
  testsGreen: tests.fail === 0 && tests.pass > 0,
  corpusSize: items.length >= 20,
};
const allOk = Object.values(acceptance).every(Boolean);

writeFileSync(path.join(REPO, "report.json"), JSON.stringify({ generatedBy: "scripts/report.ts", deterministic: true, acceptance, allAcceptanceOk: allOk, metrics, perTranscript: rows }, null, 2) + "\n");

const md: string[] = [];
const okMark = (b: boolean) => (b ? "PASS" : "**FAIL**");
md.push("# code-guard report (option 2: bulk directory)", "", `Generated by \`npm run report\` (offline; fake models only). OpenClaw ${ocVersion}, node ${process.version}. Spec: docs/code-guard-host-contract-design.md @ 3f4354a.`, "");
md.push(`**Overall: ${allOk ? "ALL ACCEPTANCE CRITERIA PASS" : "ACCEPTANCE FAILURE"}**`, "");
md.push("## Acceptance criteria", "", "| Criterion | Result | Value |", "|---|---|---|");
md.push(`| Bulk file valid (name+sha+bytes) and first line names it, 100% | ${okMark(acceptance.bulkPublish100)} | ${agg.bulkOk}/${agg.runs} files; first line ${agg.firstLineOk}/${agg.runs}; persisted byte-identical ${agg.persistedOk}/${agg.runs}; blocks ${agg.blockBytesOk} bytes / ${agg.blockShaOk} sha |`);
md.push(`| Manifest configSchema == src/config.ts | ${okMark(acceptance.schemaParity)} | ${metrics.schemaParity.properties.join(", ")} |`);
md.push(`| Fault modes safe (failures throw, host lands on built-in) | ${okMark(acceptance.faultModesSafe)} | ${modeRows.map((r) => `${r.mode}: ${r.returned}r/${r.threw}t`).join(", ")} |`);
md.push(`| Abort re-thrown, never converted to fallback | ${okMark(acceptance.abortRethrown)} | ${abort.rethrown}/${abort.scenarios}; wrong fallbacks ${abort.fallbackRanWrongly} |`);
md.push(`| Two-round chain carries every reference | ${okMark(acceptance.chain)} | ${chain.ok}/${chain.transcripts} transcripts; ${chain.refsCarried}/${chain.refsTotal} references carried (depth 3 verified in tests) |`);
md.push(`| Host contract vs installed dist | ${okMark(acceptance.hostContractVerified)} | ${contract.map((c) => (c.ok === true ? "ok" : String(c.ok))).join(", ")} |`);
md.push(`| Real corpus secret scan | ${okMark(acceptance.realScanClean)} | ${realFiles} files, ${realScanHits} remaining hits |`);
md.push(`| Test suite | ${okMark(acceptance.testsGreen)} | ${tests.pass}/${tests.total} pass, ${tests.fail} fail, ${tests.skipped} skipped |`, "");

md.push("## Corpus", "", `- ${items.length} transcripts: **${synthetic} synthetic** (committed) + **${real} real** (scrubbed copies, gitignored).`, `- ${agg.blocks} fenced blocks extracted in total.`, "");

md.push("## Fault matrix (host view)", "", "| Mode | Runs | Returned | Threw | Host fell back | Fallback was built-in text |", "|---|---|---|---|---|---|");
for (const r of modeRows) md.push(`| ${r.mode} | ${r.runs} | ${r.returned} | ${r.threw} | ${r.fallbackOk}/${r.threw} | ${r.fallbackIsBuiltin}/${r.threw} |`);
md.push("", "`hangs-until-abort` throws the caller's abort reason, which the host re-throws (no fallback); it is counted in the abort row: " + `${abort.rethrown}/${abort.scenarios} abort scenarios re-threw correctly.`, "");

const T = metrics.tokenCostEstimate;
md.push("## Token cost vs a built-in-style summary (ESTIMATE)", "", `Method: ${T.method}.`, "", "| | Prompt tokens | Model output tokens | LLM-call tokens | Stored summary tokens |", "|---|---|---|---|---|");
md.push(`| built-in style (code left inline) | ${T.builtInStyleBaseline.promptTokens} | ${T.builtInStyleBaseline.modelOutputTokens} | ${T.builtInStyleBaseline.llmCallTokens} | n/a |`);
md.push(`| code-guard option 2 | ${T.codeGuard.promptTokens} | ${T.codeGuard.modelOutputTokens} | ${T.codeGuard.llmCallTokens} | ${T.codeGuard.storedSummaryTokens} |`, "");
md.push(`LLM-call delta vs baseline: **${T.llmCallDeltaVsBaselinePct}%** (positive = code-guard costs more). Option 2 moves every code body out of the prompt (replaced by [[CODE-GUARD-BLOCK:n]] markers), so the guard prompt is smaller than the inline transcript; the fixed cost is the system prompt and the file/reference lines.`, "");

md.push("## Per-transcript results (obedient model)", "", "| Transcript | Kind | Msgs | Blocks | Bulk ok | Prompt chars (guard / baseline) | Output chars | Final chars |", "|---|---|---|---|---|---|---|---|");
for (const r of rows) md.push(`| ${r.id} | ${r.kind} | ${r.messages} | ${r.blocks} | ${r.bulk_ok ? "yes" : "**NO**"} | ${r.prompt_chars_guard} / ${r.prompt_chars_baseline} | ${r.output_chars} | ${r.final_chars} |`);
md.push("");

md.push("## Host contract (installed openclaw dist, static checks)", "");
for (const c of contract) md.push(`- ${c.ok === true ? "[x]" : c.ok === "skipped" ? "[ ] (skipped)" : "[ ] **FAILED**"} ${c.name}`);
md.push("", "## What is verified and what is not (read this)", "");
md.push(
  "**Verified here (offline, deterministic):** bulk-file publish (exclusive atomic write, byte/sha round trip, name grammar), the exact provider return text and its behaviour under the host's 16 000-char summary budget (mirrored capCompactionSummary), reference carry-forward (2 and 3 rounds), the full fault matrix through a simulated host try/catch that mirrors the installed dist, abort propagation, schema parity between manifest and code, and registration through the real `definePluginEntry`.",
  "",
  "**NOT verified:**",
  "- Behaviour with a **real LLM**. All model behaviour is scripted; how faithfully a real gatekeeper/chat model follows the CODE-GUARD RULES is unmeasured. Expect some real-world fallbacks.",
  "- **Loading in a live Gateway.** The plugin was never installed, enabled or run inside OpenClaw (forbidden by the task). Manifest fields and `api.runtime.llm.complete` permissions are checked against docs/dist text only.",
  "- **Token numbers** are chars/4 estimates over scripted outputs, not tokenizer or billing figures.",
  "- The raw (unfenced) code path: only fenced blocks and prior-summary references are covered, per the SPEC.",
  "",
  "**Real corpus:** scrubbed copies read read-only from agent transcripts; scrubbing is regex plus an entropy heuristic with an independent scan — best-effort, not a proof. `corpus/real/` is gitignored and must never be committed or shared.",
  "",
);
writeFileSync(path.join(REPO, "REPORT.md"), md.join("\n") + "\n");
rmSync(SHARED_ROOT, { recursive: true, force: true });
console.log(`report.json + REPORT.md written. acceptance: ${allOk ? "ALL PASS" : "FAILURES: " + Object.entries(acceptance).filter(([, v]) => !v).map(([k]) => k).join(", ")}`);
process.exit(allOk ? 0 : 1);
