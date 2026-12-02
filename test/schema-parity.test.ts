import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { CONFIG_SCHEMA, REMOVED_KEYS, resolveConfig } from "../src/config.ts";
import entry from "../src/index.ts";
import { CodeGuardError } from "../src/types.ts";
import { REPO } from "./support/corpus.ts";

const SAMPLE_VALUES: Record<string, unknown> = {
  mode: "model",
  agents: [],
  artifactBase: "~/.openclaw/plugins/code-guard-compaction/agents",
  retentionDays: 30,
  pressureDays: 7,
  maxRootMb: 100,
  maxInlineLines: 40,
  maxSummaryChars: 7500,
  sessionBucket: "s-abc",
  activeMessages: 6,
  maxActiveBlocks: 12,
  llmModel: "gatekeeper/chat",
};

describe("schema parity and removed-key behaviour", () => {
  it("openclaw.plugin.json configSchema matches src/config.ts exactly", () => {
    const manifest = JSON.parse(readFileSync(path.join(REPO, "openclaw.plugin.json"), "utf8"));
    assert.deepEqual(manifest.configSchema, JSON.parse(JSON.stringify(CONFIG_SCHEMA)));
    assert.equal(manifest.id, entry.id);
    assert.deepEqual(manifest.categories, ["context"]);
    assert.equal(manifest.activation?.onStartup, true);
    const pkg = JSON.parse(readFileSync(path.join(REPO, "package.json"), "utf8"));
    assert.deepEqual(pkg.openclaw.extensions, ["./dist/index.js"]);
  });

  it("every removed key (incl. llmModel) fails validation until an approved migration removes it", () => {
    for (const key of REMOVED_KEYS) {
      assert.throws(
        () => resolveConfig({ [key]: SAMPLE_VALUES[key] }),
        (e: unknown) => e instanceof CodeGuardError && e.code === "config" && (e as Error).message.includes(key),
        `${key} must be rejected`,
      );
    }
    // the flat option-2 shape with two removed keys present
    assert.throws(() => resolveConfig({ enabled: true, agents: [], mode: "model" }), /removed key\(s\): agents, mode/);
  });

  it("unknown keys fail validation; valid configs resolve with defaults", () => {
    assert.throws(() => resolveConfig({ foo: 1 }), /unknown key\(s\): foo/);
    assert.deepEqual(resolveConfig(undefined), { enabled: true, artifactRoot: "~/.openclaw/plugins/code-guard-compaction/agents/_shared", maxSummaryTokens: 4096 });
    assert.deepEqual(resolveConfig({ enabled: false, artifactRoot: "/srv/cg", maxSummaryTokens: 1000 }), { enabled: false, artifactRoot: "/srv/cg", maxSummaryTokens: 1000 });
    assert.throws(() => resolveConfig({ maxSummaryTokens: 100 }), /maxSummaryTokens/);
    assert.throws(() => resolveConfig({ enabled: "yes" }), /enabled must be a boolean/);
  });
});
