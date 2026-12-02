import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createProvider } from "../src/provider.ts";
import type { CompleteFn } from "../src/types.ts";
import { makeFake } from "./support/fakeModels.ts";
import { hostPersistedSummary, MAX_SUMMARY_CHARS } from "./support/host.ts";
import { silentLogger, tmpRoot } from "./support/tmp.ts";

const MESSAGES = [{ role: "user", content: "```\ncode\n```" }];

function runWith(complete: CompleteFn) {
  return createProvider({ complete, logger: silentLogger, config: { enabled: true, artifactRoot: tmpRoot(), maxSummaryTokens: 4096 } }).core.run({ messages: MESSAGES });
}

describe("file-name placement vs host summary budget", () => {
  it("normal budget: persisted summary is byte-identical to the provider return", async () => {
    const d = await runWith(makeFake({ mode: "obedient" }).complete);
    const persisted = hostPersistedSummary(d.text, MAX_SUMMARY_CHARS);
    assert.equal(persisted, d.text);
    assert.equal(persisted.split("\n")[0], `Code guard file: ${d.bulkPath}`);
  });

  it("tight budget: the exact first line survives tail trimming", async () => {
    const d = await runWith(makeFake({ mode: "obedient" }).complete);
    const firstLine = `Code guard file: ${d.bulkPath}`;
    const maxChars = 2 * (firstLine.length + 46); // body slot = firstLine.length + 46
    const persisted = hostPersistedSummary(d.text, maxChars);
    assert.equal(persisted.split("\n")[0], firstLine, "first line intact under the host's ceil(budget/2) body slot");
    assert.ok(persisted.includes("[Compaction summary truncated to fit budget]"));
  });

  it("tiny budget: first line is truncated - documented host limitation, reported not hidden", async () => {
    const d = await runWith(makeFake({ mode: "obedient" }).complete);
    const firstLine = `Code guard file: ${d.bulkPath}`;
    const persisted = hostPersistedSummary(d.text, 40); // body slot 20 < 46 -> pure prefix cut
    assert.equal(persisted, d.text.slice(0, 20));
    assert.ok(!persisted.endsWith(firstLine), "at extremely small budgets the file line cannot survive");
  });

  it("large summary under the default 16000-char budget keeps the first line", async () => {
    const long: CompleteFn = async () => ({ text: "## Progress\n" + "x".repeat(20_000) });
    const d = await runWith(long);
    assert.ok(d.text.length > MAX_SUMMARY_CHARS);
    const persisted = hostPersistedSummary(d.text, MAX_SUMMARY_CHARS);
    assert.equal(persisted.split("\n")[0], `Code guard file: ${d.bulkPath}`);
    assert.ok(persisted.includes("[Compaction summary truncated to fit budget]"));
  });
});
