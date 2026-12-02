import assert from "node:assert/strict";
import { existsSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { BULK_NAME } from "../src/bulk.ts";
import { createProvider } from "../src/provider.ts";
import type { GuardConfig } from "../src/types.ts";
import { makeFake } from "./support/fakeModels.ts";
import { hostCompact } from "./support/host.ts";
import { silentLogger, tmpRoot } from "./support/tmp.ts";

const MESSAGES = [{ role: "user", content: "```\ncode\n```" }];
const BUILTIN = "BUILTIN SUMMARY OF ORIGINAL MESSAGES";

function providerAt(root: string, mode: "obedient" | "throws" | "returns-empty" | "returns-fenced") {
  const config: GuardConfig = { enabled: true, artifactRoot: root, maxSummaryTokens: 4096 };
  return createProvider({ complete: makeFake({ mode }).complete, logger: silentLogger, config });
}

describe("fallback matrix (host view)", () => {
  it("normal: host uses the provider summary", async () => {
    const provider = providerAt(tmpRoot(), "obedient");
    const out = await hostCompact(provider, { messages: MESSAGES }, () => BUILTIN);
    assert.equal(out.source, "provider");
    assert.ok(out.summary.startsWith("Code guard file: "));
    assert.deepEqual(out.warnings, []);
  });

  it("storage failure: provider throws, host summarizes the ORIGINAL messages, no partial file exists", async () => {
    const parent = tmpRoot();
    const rootAsFile = path.join(parent, "not-a-dir");
    writeFileSync(rootAsFile, "x"); // artifactRoot is a regular file -> mkdir/publish fails
    const provider = providerAt(rootAsFile, "obedient");
    const out = await hostCompact(provider, { messages: MESSAGES }, () => BUILTIN);
    assert.equal(out.source, "fallback");
    assert.equal(out.summary, BUILTIN);
    assert.match(out.warnings[0]!, /bulk root unavailable/);
    assert.equal(readdirSync(parent).filter((f) => BULK_NAME.test(f)).length, 0, "no partial file was ever referenced");
  });

  it("model error/timeout: provider throws; the published file is complete but unreferenced by the fallback summary", async () => {
    const root = tmpRoot();
    const provider = providerAt(root, "throws");
    const out = await hostCompact(provider, { messages: MESSAGES }, () => BUILTIN);
    assert.equal(out.source, "fallback");
    assert.equal(out.summary, BUILTIN);
    assert.match(out.warnings[0]!, /forced model failure/);
    const files = readdirSync(root).filter((f) => BULK_NAME.test(f));
    assert.equal(files.length, 1, "a complete (unreferenced) file remains, removed later by age");
  });

  it("empty output: provider throws instead of returning empty; host falls back", async () => {
    const provider = providerAt(tmpRoot(), "returns-empty");
    const out = await hostCompact(provider, { messages: MESSAGES }, () => BUILTIN);
    assert.equal(out.source, "fallback");
    assert.match(out.warnings[0]!, /model output rejected: empty/);
  });

  it("fenced-code output: provider throws; host falls back", async () => {
    const provider = providerAt(tmpRoot(), "returns-fenced");
    const out = await hostCompact(provider, { messages: MESSAGES }, () => BUILTIN);
    assert.equal(out.source, "fallback");
    assert.match(out.warnings[0]!, /model output rejected: fenced-code/);
  });

  it("caller abort propagates through the host (no fallback)", async () => {
    const provider = providerAt(tmpRoot(), "obedient");
    const ac = new AbortController();
    ac.abort(new Error("user abort"));
    await assert.rejects(hostCompact(provider, { messages: MESSAGES, signal: ac.signal }, () => BUILTIN), /user abort/);
  });

  it("disabled provider: throws, host falls back", async () => {
    const root = path.join(tmpRoot(), "cg"); // not created: a disabled provider must touch no fs
    const config: GuardConfig = { enabled: false, artifactRoot: root, maxSummaryTokens: 4096 };
    const provider = createProvider({ complete: makeFake({ mode: "obedient" }).complete, logger: silentLogger, config });
    const out = await hostCompact(provider, { messages: MESSAGES }, () => BUILTIN);
    assert.equal(out.source, "fallback");
    assert.ok(!existsSync(root));
  });
});
