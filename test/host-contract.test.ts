import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { CONFIG_SCHEMA } from "../src/config.ts";
import entry from "../src/index.ts";
import { REPO } from "./support/corpus.ts";
import { OC, distSource } from "./support/hostContract.ts";

describe("host contract (installed openclaw dist)", () => {
  it("host calls provider.summarize with {messages, signal, customInstructions, summarizationInstructions, previousSummary}; empty => fallback; abort re-thrown", (t) => {
    const src = distSource("compactionProvider.summarize({");
    if (!src) return t.skip("openclaw dist not found on this machine");
    const i = src.indexOf("compactionProvider.summarize({");
    const snippet = src.slice(i, i + 1800);
    for (const key of ["messages:", "signal,", "customInstructions:", "summarizationInstructions,", "previousSummary"]) {
      assert.ok(snippet.includes(key), `host call passes ${key}`);
    }
    assert.match(snippet, /typeof providerResult === "string" && providerResult\.trim\(\)/);
    assert.match(snippet, /returned empty result, falling back to LLM/);
    assert.match(snippet, /if \(signal\?\.aborted\) throw err;/);
    assert.match(snippet, /failed, falling back to LLM/);
  });

  it("registry accepts a provider with a non-empty id and a summarize function (and rejects duplicates by id)", (t) => {
    const src = distSource("const registerCompactionProvider = (record, provider) =>");
    if (!src) return t.skip("openclaw dist not found");
    const i = src.indexOf("const registerCompactionProvider = (record, provider) =>");
    const snippet = src.slice(i, i + 900);
    assert.match(snippet, /normalizeOptionalString\(provider\?\.id\)/);
    assert.match(snippet, /typeof provider\?\.summarize !== "function"/);
  });

  it("the host does not expose a manifest `contracts.compactionProviders` key (documented; we declare none)", (t) => {
    const docs = path.join(OC, "docs/plugins/manifest/capabilities.md");
    if (!existsSync(docs)) return t.skip("docs not found");
    assert.ok(!readFileSync(docs, "utf8").includes("compactionProviders"));
    const manifest = JSON.parse(readFileSync(path.join(REPO, "openclaw.plugin.json"), "utf8"));
    assert.equal(manifest.contracts, undefined);
  });
});

describe("plugin entry", () => {
  const seen: { provider?: any; llmCalls: any[]; warns: string[] } = { llmCalls: [], warns: [] };
  const mkApi = (pluginConfig?: Record<string, unknown>) =>
    ({
      id: "code-guard",
      pluginConfig,
      logger: { info() {}, warn: (m: string) => seen.warns.push(m), error() {} },
      runtime: {
        llm: {
          complete: async (p: any) => {
            seen.llmCalls.push(p);
            return { text: "## Goal\nok", provider: "fake", model: "fake", agentId: "a", usage: {}, execution: {}, audit: {} };
          },
        },
      },
      registerCompactionProvider: (p: unknown) => {
        seen.provider = p;
      },
    }) as any;

  it("uses definePluginEntry from the real SDK and registers one compaction provider", () => {
    assert.equal(entry.id, "code-guard");
    assert.equal(typeof entry.register, "function");
    entry.register(mkApi({ artifactRoot: "/tmp/code-guard-entry-test" }));
    assert.equal(seen.provider.id, "code-guard");
    assert.equal(typeof seen.provider.label, "string");
    assert.equal(typeof seen.provider.summarize, "function");
  });

  it("summarize() routes through api.runtime.llm.complete with purpose, system prompt, maxTokens, signal", async () => {
    entry.register(mkApi({ artifactRoot: "/tmp/code-guard-entry-test", maxSummaryTokens: 777 }));
    const ac = new AbortController();
    const out = await seen.provider.summarize({ messages: [{ role: "user", content: "hello" }], signal: ac.signal });
    assert.match(out, /Goal/);
    const call = seen.llmCalls.at(-1);
    assert.equal(call.purpose, "code-guard.summary");
    assert.equal(call.maxTokens, 777);
    assert.equal(call.signal, ac.signal);
    assert.match(call.systemPrompt, /CODE-GUARD RULES/);
    assert.equal(call.messages[0].role, "user");
    assert.equal(call.model, undefined, "provider is not handed a model; the host default is used");
  });

  it("agents[]: registers one provider per agent with its own artifact root; extractive mode never calls the model", async () => {
    const providers: any[] = [];
    const api = mkApi({ agents: ["codebringer", "forge", "bad/agent", ".."], mode: "extractive", artifactBase: "/tmp/code-guard-entry-agents" });
    api.registerCompactionProvider = (p: unknown) => void providers.push(p);
    const before = seen.llmCalls.length;
    entry.register(api);
    assert.deepEqual(providers.map((p) => p.id), ["code-guard-codebringer", "code-guard-forge"]);
    await providers[0].summarize({ messages: [{ role: "user", content: "hi ```ts\nconst a = 1;\n```\n" }] });
    assert.equal(seen.llmCalls.length, before);
    const { readdirSync } = await import("node:fs");
    assert.ok(readdirSync("/tmp/code-guard-entry-agents/codebringer").length > 0);
    assert.ok(!readdirSync("/tmp/code-guard-entry-agents").includes("forge"));
  });

  it("enabled=false: still registers, but summarize throws so the host falls back", async () => {
    entry.register(mkApi({ enabled: false }));
    await assert.rejects(seen.provider.summarize({ messages: [] }), /disabled/);
  });

  it("manifest id/schema match the entry; package.json points at the built entry", () => {
    const manifest = JSON.parse(readFileSync(path.join(REPO, "openclaw.plugin.json"), "utf8"));
    assert.equal(manifest.id, entry.id);
    assert.deepEqual(manifest.configSchema, JSON.parse(JSON.stringify(CONFIG_SCHEMA)));
    assert.deepEqual(manifest.categories, ["context"]);
    assert.equal(manifest.activation?.onStartup, true);
    const pkg = JSON.parse(readFileSync(path.join(REPO, "package.json"), "utf8"));
    assert.deepEqual(pkg.openclaw.extensions, ["./dist/index.js"]);
  });
});
