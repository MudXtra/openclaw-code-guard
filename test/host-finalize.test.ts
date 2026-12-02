import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { existsSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createProvider } from "../src/provider.ts";
import { makeFake } from "./support/fakeModels.ts";
import { silentLogger, tmpRoot } from "./support/tmp.ts";
import { OC } from "./support/hostContract.ts";
import type { CompactionProviderLike } from "../src/provider.ts";

/**
 * Item 7 (amendment verification): the provider's exact return text is run through the REAL host
 * functions - capCompactionSummary and fitCompactionSummary from the installed
 * dist/agent-core-*.mjs - not the test mirror in support/host.ts. The plugin's output contract is
 * a plain string, so the host's capping either passes it through byte-identically (under budget)
 * or cuts the model tail while keeping the `Code guard file:` first line intact (over budget);
 * the wrapper lines and model text are never reordered, rewritten or corrupted by the host.
 */

const distDir = path.join(OC, "dist");
const hasDist = existsSync(distDir);

async function realAgentCore(): Promise<{
  capCompactionSummary: (summary: string, maxChars?: number, preservedSuffix?: string) => string;
  fitCompactionSummary: (tokenBudget: number | undefined, render: (maxChars: number) => { summary: string } | undefined) => { ok: boolean; value?: { summary: string } };
  MAX_COMPACTION_SUMMARY_CHARS: number;
  SUMMARY_TRUNCATED_MARKER: string;
} | undefined> {
  if (!hasDist) return undefined;
  const mod = await import(path.join(distDir, "agent-core-Cw_X2W2Y.mjs")).catch(() => undefined);
  if (!mod) return undefined;
  const m = mod as Record<string, unknown>;
  if (typeof m["y"] !== "function" || typeof m["b"] !== "function") return undefined;
  return {
    capCompactionSummary: m["y"] as (s: string, m?: number, sfx?: string) => string,
    fitCompactionSummary: m["b"] as (t: number | undefined, r: (n: number) => { summary: string } | undefined) => { ok: boolean; value?: { summary: string } },
    MAX_COMPACTION_SUMMARY_CHARS: m["_"] as number,
    SUMMARY_TRUNCATED_MARKER: m["v"] as string,
  };
}

const MSG = [{ role: "user" as const, content: "```ts\nconst a = 1;\n```" }];

async function providerText(extraProseChars = 0): Promise<{ text: string; bulkPath: string }> {
  const root = tmpRoot();
  const prose = "x".repeat(extraProseChars);
  const provider = createProvider({
    complete: makeFake({ mode: "custom", text: `## Goal\nKeep going.${prose}` }).complete,
    logger: silentLogger,
    config: { enabled: true, artifactRoot: root, maxSummaryTokens: 4096 },
  });
  const d = await provider.core.run({ messages: MSG, previousSummary: undefined });
  return { text: d.text, bulkPath: d.bulkPath };
}

describe("host finalize/budget against the real dist functions (item 7)", () => {
  it("skips cleanly when the installed openclaw dist is unavailable", { skip: hasDist ? false : "openclaw dist not found" }, async () => {
    const host = await realAgentCore();
    assert.ok(host, "agent-core module exports capCompactionSummary (y) and fitCompactionSummary (b)");
  });

  it("under the real 16 000-char budget the host persists the provider text byte-identically", { skip: hasDist ? false : "openclaw dist not found" }, async () => {
    const host = await realAgentCore();
    if (!host) return;
    const { text } = await providerText();
    assert.ok(text.length <= host.MAX_COMPACTION_SUMMARY_CHARS);
    assert.equal(host.capCompactionSummary(text), text, "capCompactionSummary passes in-budget text through unchanged");
    const fitted = host.fitCompactionSummary(undefined, (maxChars) => ({ summary: host.capCompactionSummary(text, maxChars) }));
    assert.equal(fitted.ok, true);
    assert.equal(fitted.value?.summary, text, "fitCompactionSummary at unlimited budget keeps the exact provider text");
  });

  it("over the real budget the Code guard file line and wrapper survive; only the model tail is cut", { skip: hasDist ? false : "openclaw dist not found" }, async () => {
    const host = await realAgentCore();
    if (!host) return;
    const { text, bulkPath } = await providerText(20_000); // model text alone exceeds 16 000 chars
    assert.ok(text.length > host.MAX_COMPACTION_SUMMARY_CHARS);
    const capped = host.capCompactionSummary(text);
    assert.ok(capped.startsWith(`Code guard file: ${bulkPath}\n`), "first line intact");
    assert.ok(capped.includes("## Goal"), "model section survives in the prefix");
    assert.ok(capped.includes(host.SUMMARY_TRUNCATED_MARKER), "host marker appended");
    assert.ok(capped.length <= host.MAX_COMPACTION_SUMMARY_CHARS, "respects the real budget");
    // The cut only removes trailing model prose: the capped prefix is a prefix of the provider text.
    assert.ok(text.startsWith(capped.replace(host.SUMMARY_TRUNCATED_MARKER, "")), "no reordering or rewriting, only tail removal");
  });

  it("fitCompactionSummary finds a fitting render for the provider text at a finite token budget", { skip: hasDist ? false : "openclaw dist not found" }, async () => {
    const host = await realAgentCore();
    if (!host) return;
    const { text, bulkPath } = await providerText();
    const tokenBudget = Math.ceil(text.length / 4); // exactly enough tokens for this text
    const fitted = host.fitCompactionSummary(tokenBudget, (maxChars) => ({ summary: host.capCompactionSummary(text, maxChars) }));
    assert.equal(fitted.ok, true);
    assert.ok(fitted.value!.summary.startsWith(`Code guard file: ${bulkPath}`), "fitted summary keeps the exact header");
  });

  it("a provider whose root cannot be created throws before any host finalize could corrupt it", { skip: hasDist ? false : "openclaw dist not found" }, async () => {
    const host = await realAgentCore();
    if (!host) return;
    const parent = tmpRoot();
    const blocker = path.join(parent, "not-a-dir");
    writeFileSync(blocker, "x"); // artifactRoot under a regular file: mkdir/publish must fail
    const provider: CompactionProviderLike = createProvider({
      complete: makeFake({ mode: "obedient" }).complete,
      logger: silentLogger,
      config: { enabled: true, artifactRoot: path.join(blocker, "cg"), maxSummaryTokens: 4096 },
    });
    await assert.rejects(provider.summarize({ messages: MSG }), /code-guard: storage/);
  });
});
