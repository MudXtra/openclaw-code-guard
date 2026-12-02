import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createProvider } from "../src/provider.ts";
import type { Logger } from "../src/types.ts";
import { makeFake } from "./support/fakeModels.ts";
import { tmpRoot } from "./support/tmp.ts";

function captureLogger() {
  const lines: string[] = [];
  const logger: Logger = {
    debug: (m) => lines.push(m),
    info: (m) => lines.push(m),
    warn: (m) => lines.push(m),
    error: (m) => lines.push(m),
  };
  return { logger, lines };
}

const MESSAGES = [{ role: "user", content: 'inline marker: const SECRET_MARKER = "hunter2";\n```\nconst SECRET_MARKER = "hunter2";\n```' }];

describe("log hygiene", () => {
  it("success logs carry counts only - no code, summary text, paths or secrets", async () => {
    const { logger, lines } = captureLogger();
    const provider = createProvider({ complete: makeFake({ mode: "obedient" }).complete, logger, config: { enabled: true, artifactRoot: tmpRoot(), maxSummaryTokens: 4096 } });
    const d = await provider.core.run({ messages: MESSAGES });
    assert.ok(lines.length > 0);
    for (const line of lines) {
      assert.match(line, /^code-guard: /, `log prefix: ${line}`);
      assert.ok(!line.includes("SECRET_MARKER"), "no code bytes");
      assert.ok(!line.includes("hunter2"), "no secret-looking values");
      assert.ok(!line.includes("```"), "no fences");
      assert.ok(!line.includes(d.bulkPath), "no artifact paths");
      assert.ok(!line.includes("## Goal"), "no summary text");
    }
  });

  it("failure logs carry the category only", async () => {
    const { logger, lines } = captureLogger();
    const provider = createProvider({ complete: makeFake({ mode: "returns-empty" }).complete, logger, config: { enabled: true, artifactRoot: tmpRoot(), maxSummaryTokens: 4096 } });
    await assert.rejects(provider.summarize({ messages: MESSAGES }));
    assert.ok(lines.some((l) => l === "code-guard: model output rejected (empty); host will fall back"));
    for (const line of lines) {
      assert.match(line, /^code-guard: /);
      assert.ok(!line.includes("SECRET_MARKER") && !line.includes("hunter2") && !line.includes("```"));
    }
  });

  it("the provider error message itself contains no content", async () => {
    const provider = createProvider({ complete: makeFake({ mode: "returns-fenced" }).complete, logger: { info() {}, warn() {}, error() {} }, config: { enabled: true, artifactRoot: tmpRoot(), maxSummaryTokens: 4096 } });
    await assert.rejects(provider.summarize({ messages: MESSAGES }), (e: Error) => !e.message.includes("```") && !e.message.includes("hunter2"));
  });
});
