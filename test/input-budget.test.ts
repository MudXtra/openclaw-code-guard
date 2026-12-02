import assert from "node:assert/strict";
import { describe, it } from "node:test";
import path from "node:path";
import { buildPrompt, MAX_PROMPT_BYTES } from "../src/summarize.ts";
import type { Extraction } from "../src/extract.ts";
import type { GuardConfig, SummarizeParams } from "../src/types.ts";
import { makeFake } from "./support/fakeModels.ts";
import { silentLogger, tmpRoot } from "./support/tmp.ts";
import { createProvider } from "../src/provider.ts";

/**
 * Amendment rule 4 tests: exact 524,288 and 524,289-byte full prompts (system + user, including
 * custom instructions and Unicode), asserting one normal attempt at the cap and a single
 * content-free `input-too-large` failure with no model call one byte over.
 */

function configWithRoot(root: string): GuardConfig {
  return { enabled: true, artifactRoot: root, maxSummaryTokens: 4096 };
}

const EMPTY_EXTRACTION: Extraction = { blocks: [], reducedMessages: [] };

/**
 * Params whose combined system+user prompt is exactly `total` UTF-8 bytes for a provider rooted at
 * `root`. The provider always publishes `code-guard-<32 hex>.json`, so the bulk path length is
 * fixed regardless of the random name; with empty messages the provider's extraction matches
 * EMPTY_EXTRACTION, so the predicted byte count is exact.
 */
function paramsForPromptSize(root: string, total: number): { bytes: number; params: SummarizeParams } {
  const config = configWithRoot(root);
  const bulk = path.join(root, `code-guard-${"0".repeat(32)}.json`);
  // Measure the real framing instead of assuming the label width: adding one ASCII character to
  // customInstructions grows the user section by the label plus one byte. Derive both from buildPrompt.
  const withOne = buildPrompt(EMPTY_EXTRACTION, { messages: [], customInstructions: "x" }, config, bulk);
  const oneBytes = Buffer.byteLength(withOne.system, "utf8") + Buffer.byteLength(withOne.user, "utf8");
  const withTwo = buildPrompt(EMPTY_EXTRACTION, { messages: [], customInstructions: "xx" }, config, bulk);
  const perChar = Buffer.byteLength(withTwo.user, "utf8") - Buffer.byteLength(withOne.user, "utf8"); // 1 byte per ASCII char
  const custom = "x".repeat(1 + Math.floor((total - oneBytes) / perChar));
  const params: SummarizeParams = { messages: [], customInstructions: custom };
  const prompt = buildPrompt(EMPTY_EXTRACTION, params, config, bulk);
  const bytes = Buffer.byteLength(prompt.system, "utf8") + Buffer.byteLength(prompt.user, "utf8");
  return { bytes, params };
}

describe("input budget exact boundaries (rule 4)", () => {
  it("constant is 524,288 bytes", () => {
    assert.equal(MAX_PROMPT_BYTES, 524_288);
  });

  it("a prompt of exactly 524,288 bytes makes the one normal attempt", async () => {
    const root = tmpRoot();
    const { bytes, params } = paramsForPromptSize(root, 524_288);
    assert.equal(bytes, 524_288);
    const fake = makeFake({ mode: "obedient" });
    const provider = createProvider({ complete: fake.complete, logger: silentLogger, config: configWithRoot(root) });
    const out = await provider.summarize(params);
    assert.match(out, /^Code guard file: /);
    assert.equal(fake.calls.length, 1, "exactly one completion at the cap");
  });

  it("a prompt of 524,289 bytes fails once with code-guard: input-too-large and no model call", async () => {
    const root = tmpRoot();
    const { bytes, params } = paramsForPromptSize(root, 524_289);
    assert.equal(bytes, 524_289);
    const fake = makeFake({ mode: "obedient" });
    const provider = createProvider({ complete: fake.complete, logger: silentLogger, config: configWithRoot(root) });
    await assert.rejects(provider.summarize(params), (e: Error) => {
      assert.ok(!e.message.includes("xxxx"), "error carries no content bytes");
      return e.message === "code-guard: input-too-large";
    });
    assert.equal(fake.calls.length, 0, "no completion attempted over the cap");
  });

  it("oversize check runs after prompt building and names no content (Unicode content included)", async () => {
    // Oversize via real message content instead of custom instructions (Unicode body).
    const root = tmpRoot();
    const fake = makeFake({ mode: "obedient" });
    const provider = createProvider({ complete: fake.complete, logger: silentLogger, config: configWithRoot(root) });
    const big = "🌍".repeat(200_000); // 800,000 UTF-8 bytes of message content
    await assert.rejects(provider.summarize({ messages: [{ role: "user", content: big }] }), (e: Error) => {
      assert.ok(!e.message.includes("🌍"), "error carries no content bytes");
      return e.message === "code-guard: input-too-large";
    });
    assert.equal(fake.calls.length, 0);
  });
});
