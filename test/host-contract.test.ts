import assert from "node:assert/strict";
import { describe, it } from "node:test";
import entry from "../src/index.ts";
import { GUARD_MODEL } from "../src/summarize.ts";
import { tmpRoot } from "./support/tmp.ts";
import type { Logger } from "../src/types.ts";

interface Captured {
  providers: any[];
  services: any[];
  llmCalls: any[];
}

function mkApi(pluginConfig?: Record<string, unknown>): Captured & { api: any } {
  const cap: Captured = { providers: [], services: [], llmCalls: [] };
  const logger: Logger = { info() {}, warn() {}, error() {}, debug() {} };
  const api = {
    id: "code-guard",
    pluginConfig,
    logger,
    runtime: {
      llm: {
        complete: async (p: any) => {
          cap.llmCalls.push(p);
          return { text: "## Goal\nok", provider: "fake", model: "fake", agentId: "a", usage: {}, execution: {}, audit: {} };
        },
      },
    },
    registerCompactionProvider: (p: unknown) => void cap.providers.push(p),
    registerService: (s: unknown) => void cap.services.push(s),
  };
  return { api: api as any, ...cap };
}

describe("plugin entry (option 2)", () => {
  it("registers exactly one compaction provider and the code-guard-retention service", () => {
    const { api, providers, services } = mkApi({ artifactRoot: tmpRoot() });
    entry.register(api);
    assert.equal(entry.id, "code-guard");
    assert.deepEqual(providers.map((p) => p.id), ["code-guard"], "only the single shared provider is registered");
    assert.equal(services.length, 1);
    assert.equal(services[0].id, "code-guard-retention");
    assert.equal(services[0].apiVersion, 2);
  });

  it("summarize() routes through api.runtime.llm.complete with the fixed model, purpose, maxTokens and signal", async () => {
    const { api, providers, llmCalls } = mkApi({ artifactRoot: tmpRoot(), maxSummaryTokens: 777 });
    entry.register(api);
    const ac = new AbortController();
    const out = await providers[0].summarize({ messages: [{ role: "user", content: "hi ```ts\nconst a = 1;\n```" }], signal: ac.signal });
    assert.match(out, /Goal/);
    const call = llmCalls.at(-1);
    assert.equal(call.model, GUARD_MODEL, "the fixed gatekeeper/chat override is forwarded");
    assert.equal(call.purpose, "code-guard.summary");
    assert.equal(call.maxTokens, 777);
    assert.equal(call.signal, ac.signal);
    assert.match(call.systemPrompt, /CODE-GUARD RULES/);
    assert.ok(out.startsWith(`Code guard file: `), "first line names the bulk file");
    assert.equal(call.messages[0].role, "user");
  });

  it("a removed config key aborts registration (explicit migration required)", () => {
    const { api } = mkApi({ artifactRoot: tmpRoot(), mode: "model" });
    assert.throws(() => entry.register(api), /requires an approved migration/);
  });
});
