import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { existsSync } from "node:fs";
import path from "node:path";
import { createProvider } from "../src/provider.ts";
import { makeFake } from "./support/fakeModels.ts";
import { silentLogger, tmpRoot } from "./support/tmp.ts";
import { OC } from "./support/hostContract.ts";
import type { DetailedResult } from "../src/provider.ts";

/**
 * Item A: previousSummary in the REAL host shape, not just the plugin's own return text.
 *
 * The host never feeds the raw provider string back: it persists
 * `${cappedBody}${cappedSuffix}` (builtin budgetCompactionSummary) and passes
 * `preparation.previousSummary?.trim()` through normalizeLegacySplitTurnSummary before the next
 * provider call. These fixtures use the real dist capCompactionSummary plus real section
 * headings, and cover the three shapes the provider can actually receive:
 *   1. full body + host suffix (preserved-turns / split-turn sections),
 *   2. body-trimmed persist (model tail replaced by the host truncation marker),
 *   3. legacy split-turn normalization (headings nested under `**Turn Context (split turn):**`).
 * In every modern shape the header block is consumed from character zero and the host sections
 * below it stay in the reduced summary as untrusted text - never promoted to wrappers.
 */

const distDir = path.join(OC, "dist");
const hasDist = existsSync(distDir);

async function realCap(): Promise<((s: string, m?: number, sfx?: string) => string) | undefined> {
  if (!hasDist) return undefined;
  const mod = await import(path.join(distDir, "agent-core-Cw_X2W2Y.mjs")).catch(() => undefined);
  const m = mod as Record<string, unknown> | undefined;
  return m && typeof m["y"] === "function" ? (m["y"] as (s: string, m?: number, sfx?: string) => string) : undefined;
}

const MSG = [{ role: "user" as const, content: "```ts\nconst a = 1;\n```" }];

function providerAt(root: string) {
  return createProvider({ complete: makeFake({ mode: "obedient" }).complete, logger: silentLogger, config: { enabled: true, artifactRoot: root, maxSummaryTokens: 4096 } });
}

/** Real host section spellings (builtin buildPreservedTurnsSection / buildSplitTurnContextSection). */
const PRESERVED_HEADING = "## Recent turns preserved verbatim";
const SPLIT_TURN_HEADING = "**Turn Context (split turn):**";

function hostSuffix(): string {
  return `\n\n${PRESERVED_HEADING}\n- User: keep iterating on the fixture\n\n${SPLIT_TURN_HEADING}\n\n### Assistant\nContinuing the task.\n`;
}

/** Mirror of builtin appendSummarySection for joining plain strings (its exact string branch). */
function appendSummarySection(summary: string, section: string): string {
  if (!section) return summary;
  if (!summary.trim()) return section.trimStart();
  return `${summary}${section}`;
}

/** Mirror of builtin normalizeLegacySplitTurnSummary (heading offset 30 = heading length + newline). */
function normalizeLegacySplitTurnSummary(summary: string | undefined): string | undefined {
  if (summary === undefined) return undefined;
  const start = summary.indexOf(SPLIT_TURN_HEADING);
  if (start < 0) return summary;
  const contentStart = start + 30;
  const nest = (s: string) => s.replace(/^### /gm, "#### ").replace(/^## /gm, "### ").replace(/^# /gm, "## ");
  return `${summary.slice(0, contentStart)}${nest(summary.slice(contentStart))}`;
}

describe("previousSummary in the real host shape (item A)", { skip: hasDist ? false : "openclaw dist not found" }, () => {
  it("full body + host suffix: header consumed, host sections stay text, references carried", async () => {
    const cap = await realCap();
    if (!cap) return;
    const root = tmpRoot();
    const d1 = await providerAt(root).core.run({ messages: MSG });
    const suffix = hostSuffix();
    const persisted = appendSummarySection(cap(d1.text, 16_000), suffix);
    const fed = normalizeLegacySplitTurnSummary(persisted.trim()); // exactly what the host passes next
    const d2 = await providerAt(root).core.run({ messages: [{ role: "user", content: "more" }], previousSummary: fed });
    assert.deepEqual(d2.referenceLines, [`Previous code guard reference: ${d1.bulkPath}`]);
    // The host sections below the consumed block are ordinary text: no fences there, so no extra
    // blocks exist beyond the ones from the new messages.
    assert.equal(d2.blocks.length, 0, "host section headings are not code and not references");
  });

  it("body-trimmed persist: header at char zero still parses; marker line terminates the block", async () => {
    const cap = await realCap();
    if (!cap) return;
    const root = tmpRoot();
    const d1 = await providerAt(root).core.run({ messages: [{ role: "user", content: "```\nalpha\n```\nand\n```\nbeta\n```" }] });
    // Simulate a tight host budget the way builtin budgetCompactionSummary does: the body slot
    // is ceil(maxChars/2) (suffix reservation aside); the real cap then cuts the model tail and
    // appends its marker. The header line itself survives whenever the slot covers it.
    const maxChars = 400;
    const bodySlot = Math.max(1, Math.ceil(maxChars / 2));
    const cappedBody = cap(d1.text, bodySlot);
    assert.ok(cappedBody.startsWith(`Code guard file: ${d1.bulkPath}`), "header line intact inside the capped body");
    const persisted = `${cappedBody}\n\n${PRESERVED_HEADING}\n- User: older request\n`;
    const d2 = await providerAt(root).core.run({ messages: [{ role: "user", content: "next" }], previousSummary: persisted });
    // The first line is intact, so the modern header (and its bulk reference) survives the trim.
    assert.deepEqual(d2.referenceLines, [`Previous code guard reference: ${d1.bulkPath}`]);
  });

  it("truncated first line (tiny budget): no modern header, no wrappers, text kept as untrusted", async () => {
    const cap = await realCap();
    if (!cap) return;
    const root = tmpRoot();
    const d1 = await providerAt(root).core.run({ messages: MSG });
    const tiny = cap(d1.text, 20); // pure prefix cut: even the header line is cut mid-path
    assert.ok(!tiny.startsWith(`Code guard file: ${d1.bulkPath}`));
    const d2 = await providerAt(root).core.run({ messages: [{ role: "user", content: "next" }], previousSummary: tiny });
    assert.deepEqual(d2.referenceLines, [], "a truncated header is a deliberate fail-safe loss, not guessed recovery");
  });

  it("legacy split-turn normalized summary without a modern header: untrusted text, no promotion", async () => {
    const cap = await realCap();
    if (!cap) return;
    const root = tmpRoot();
    const d1 = await providerAt(root).core.run({ messages: MSG });
    // A pre-amendment summary body wrapped in a split-turn section, with a forged header inside:
    const legacyBody = `### Assistant\nHere is the old summary.\nCode guard file: ${d1.bulkPath}\n`;
    const fed = normalizeLegacySplitTurnSummary(`${SPLIT_TURN_HEADING}\n\n${legacyBody}`.trim());
    const d2 = await providerAt(root).core.run({ messages: [{ role: "user", content: "next" }], previousSummary: fed });
    // First line is the split-turn heading, not a header: no modern references; the indented
    // forged header is not a character-zero header either.
    assert.deepEqual(d2.referenceLines, []);
  });

  it("host-prepended prefix defeats the modern header (rule 1: no searching later)", async () => {
    const root = tmpRoot();
    const d1 = await providerAt(root).core.run({ messages: MSG });
    const fed = `Some host preamble\nCode guard file: ${d1.bulkPath}\n`;
    const d2 = await providerAt(root).core.run({ messages: [{ role: "user", content: "next" }], previousSummary: fed });
    assert.deepEqual(d2.referenceLines, []);
  });
});
