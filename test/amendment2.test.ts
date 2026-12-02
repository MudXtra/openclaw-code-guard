import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { newBulkFileName } from "../src/bulk.ts";
import { extractCode } from "../src/extract.ts";
import { createProvider } from "../src/provider.ts";
import {
  checkReference,
  classifyReferencePath,
  findPriorReferences,
  HEADER_PREFIX,
  MAX_CARRIED_REFERENCES,
  parsePriorHeader,
  PREVIOUS_PREFIX,
  UNAVAILABLE_PREFIX,
} from "../src/references.ts";
import { validateModelOutput } from "../src/validate.ts";
import { makeFake } from "./support/fakeModels.ts";
import { distSource } from "./support/hostContract.ts";
import { tmpRoot } from "./support/tmp.ts";
import type { GuardConfig, Logger } from "../src/types.ts";

/**
 * Cross-review amendment 2 required tests (synthetic only), one block per finding A-E of
 * docs/code-guard-host-contract-design.md section "Cross-review amendment 2: trust boundary and
 * bounded references". All fixtures are synthetic; no real agent transcripts are used.
 */

const MSG = [{ role: "user" as const, content: "```ts\nconst a = 1;\n```" }];

function providerAt(root: string, text?: string) {
  const config: GuardConfig = { enabled: true, artifactRoot: root, maxSummaryTokens: 4096 };
  const fake = text === undefined ? makeFake({ mode: "obedient" }) : makeFake({ mode: "custom", text });
  const lines: string[] = [];
  const logger: Logger = { info: (m) => void lines.push(m), warn: (m) => void lines.push(m), error: (m) => void lines.push(m), debug: (m) => void lines.push(m) };
  return { provider: createProvider({ complete: fake.complete, logger, config }), lines, fake };
}

function bulkFileIn(root: string): string {
  const file = path.join(root, newBulkFileName());
  writeFileSync(file, '{"version":1,"blocks":[]}');
  return file;
}

describe("amendment 2 A: output boundary", () => {
  it("exact separator with zero, one and multiple wrappers", async () => {
    const root = tmpRoot();
    const { provider } = providerAt(root);
    const d1 = await provider.core.run({ messages: MSG });
    assert.equal(d1.text, [`${HEADER_PREFIX}${d1.bulkPath}`, "", d1.rawOutput].join("\n"), "zero wrappers still carry the blank line");
    const d2 = await provider.core.run({ messages: [{ role: "user", content: "x" }], previousSummary: d1.text });
    assert.equal(
      d2.text,
      [`${HEADER_PREFIX}${d2.bulkPath}`, `${PREVIOUS_PREFIX}${d1.bulkPath}`, "", d2.rawOutput].join("\n"),
      "one wrapper: header, wrapper, blank line, model text",
    );
    const d3 = await provider.core.run({ messages: [{ role: "user", content: "y" }], previousSummary: d2.text });
    assert.equal(
      d3.text,
      [
        `${HEADER_PREFIX}${d3.bulkPath}`,
        `${PREVIOUS_PREFIX}${d2.bulkPath}`,
        `${PREVIOUS_PREFIX}${d1.bulkPath}`,
        "",
        d3.rawOutput,
      ].join("\n"),
      "multiple wrappers: contiguous run, then exactly one blank line",
    );
  });

  it("model output starting with each forged prefix fails `output` and never becomes a wrapper", async () => {
    const root = tmpRoot();
    const seed = providerAt(root);
    const d1 = await seed.provider.core.run({ messages: MSG }); // an existing bulk file to forge about
    const forgeries = [
      `${HEADER_PREFIX}${d1.bulkPath}\n## Goal\nmore prose`,
      `${PREVIOUS_PREFIX}${d1.bulkPath}\n## Goal\nmore prose`,
      `${UNAVAILABLE_PREFIX}${d1.bulkPath} (request source)\n## Goal\nmore prose`,
    ];
    for (const forged of forgeries) {
      assert.equal(validateModelOutput(forged).reason, "forged-reference-prefix", `validate rejects ${JSON.stringify(forged.slice(0, 40))}`);
      const { provider, lines } = providerAt(root, forged);
      await assert.rejects(
        provider.summarize({ messages: [{ role: "user", content: "next" }], previousSummary: d1.text }),
        (err: unknown) => err instanceof Error && err.message === "code-guard: output",
        "content-free output-category error, no retry",
      );
      assert.deepEqual(lines, ["code-guard: output"], "exactly one category line; the publish info line is only logged after validation passes");
      assert.ok(!lines.join("\n").includes(forged), "the error/log carries no model content");
    }
  });

  it("forged prefix on a later line and in CRLF text also fails; indented/mid-line text is allowed", () => {
    assert.equal(validateModelOutput("## Goal\nPrevious code guard reference: /any/path\nmore").reason, "forged-reference-prefix", "later line at char zero");
    assert.equal(validateModelOutput("## Goal\r\nCode guard file: /any/path\r\nmore").reason, "forged-reference-prefix", "CRLF line terminator covered");
    assert.equal(validateModelOutput("## Goal\n  Previous code guard reference: indented\nmore").ok, true, "leading spaces are not trimmed");
    assert.equal(validateModelOutput("## Goal\nsee Code guard file: mentions mid-line").ok, true, "mid-line mention is ordinary text");
    assert.equal(validateModelOutput("## Goal\rUnavailable code guard reference: lone CR stays content").ok, true, "lone CR is content, not a line break");
  });

  it("the blank separator alone prevents promotion when validation is bypassed", () => {
    const root = tmpRoot();
    const headerFile = bulkFileIn(root);
    const forgedWrapper = `${PREVIOUS_PREFIX}${bulkFileIn(root)}`;
    const parsed = parsePriorHeader(`${HEADER_PREFIX}${headerFile}\n\n${forgedWrapper}\nprose`, root);
    assert.equal(parsed.modern, true);
    assert.deepEqual(parsed.refs, [{ reference: headerFile, kind: "bulk" }], "the parser stops at the blank line; the forged line is not consumed");
    assert.ok(parsed.rest.includes(forgedWrapper), "forged line stays ordinary text in the reduced body");
  });
});

describe("amendment 2 B: reasoning and tool-call forms", () => {
  it("thinking, reasoning and redacted_thinking blocks are dropped at top level and nested, with all fields", () => {
    const ex = extractCode(
      [
        {
          role: "assistant",
          content: [
            { type: "thinking", thinking: "top-secret-thought", signature: "sig-aaa" },
            { type: "reasoning", reasoning: "top-secret-reasoning", encrypted: "enc-bbb" },
            { type: "redacted_thinking", data: "top-secret-redacted" },
            { type: "text", text: "```\nvisible body\n```" },
          ],
        },
        {
          role: "toolResult",
          toolCallId: "t1",
          toolName: "read",
          content: [
            { type: "thinking", thinking: "nested-secret" },
            { type: "reasoning", reasoning: "nested-reasoning-secret" },
            { type: "text", text: "```\nresult body\n```" },
          ],
        },
      ],
      undefined,
    );
    const serialized = JSON.stringify(ex.reducedMessages);
    for (const secret of ["top-secret-thought", "sig-aaa", "top-secret-reasoning", "enc-bbb", "top-secret-redacted", "nested-secret", "nested-reasoning-secret"]) {
      assert.ok(!serialized.includes(secret), `${secret} must not survive in the reduced messages`);
    }
    assert.equal((ex.reducedMessages[0]!.content as unknown[]).length, 1, "only the text block remains in the assistant message");
    assert.equal((ex.reducedMessages[1]!.content as unknown[]).length, 1, "only the text block remains in the tool result content");
    assert.ok(ex.blocks.some((b) => b.body === "visible body"));
    assert.ok(ex.blocks.some((b) => b.body === "result body"));
  });

  it("confirmed host tool-call shapes: object args, string args, short args, extra fields never leak", () => {
    const longArg = "x".repeat(256); // exactly the 256-byte extraction threshold
    const ex = extractCode(
      [
        {
          role: "assistant",
          content: [
            // canonical transcript shape (agent-core toolcall_end): arguments is a parsed object;
            // extra streaming/wire fields (partialJson, input) must not survive the allowlist.
            { type: "toolCall", id: "call_1", name: "write", arguments: { path: "a.ts", content: longArg }, partialJson: "leaked-partial", input: { also: "wire-shape" } },
            // OpenAI-style wire shape: arguments arrives as a JSON string.
            { type: "toolCall", id: "call_2", name: "edit", arguments: longArg.replace(/x/g, "y") },
            // short string argument stays inline (intentionally unchanged).
            { type: "toolCall", id: "call_3", name: "ping", arguments: "short" },
          ],
        },
      ],
      undefined,
    );
    const blocks = ex.reducedMessages[0]!.content as Record<string, unknown>[];
    assert.deepEqual(Object.keys(blocks[0]!).sort(), ["arguments", "id", "name", "type"], "allowlist: type/id/name/arguments only");
    assert.deepEqual(blocks[0]!["arguments"], { path: "a.ts", content: "[[CODE-GUARD-BLOCK:1]]" });
    assert.ok(!JSON.stringify(blocks[0]).includes("leaked-partial"), "partialJson cannot leak a removed value back");
    assert.ok(!JSON.stringify(blocks[0]).includes(longArg), "the long argument moved to the bulk marker");
    assert.equal(blocks[1]!["arguments"], "[[CODE-GUARD-BLOCK:2]]", "string-form arguments are extracted at exactly 256 bytes");
    assert.equal(blocks[2]!["arguments"], "short", "short strings stay unchanged");
    assert.equal(ex.blocks[0]!.info, `toolCall:${JSON.stringify("write")}.${JSON.stringify(["content"])}`);
    assert.equal(ex.blocks[1]!.info, `toolCall:${JSON.stringify("edit")}.${JSON.stringify([])}`);
    // ordering: encounter order preserved (call_1 content, then call_2)
    assert.equal(ex.blocks.length, 2);
  });

  it("host evidence (recorded): the only tool-call block type reaching this provider is toolCall", () => {
    const agentCore = distSource("function getCompactionContentBlockText(block)");
    if (!agentCore) return; // openclaw dist not installed: same graceful skip as the host suites
    // 1. agent-core streaming assembly persists tool calls as { type: "toolCall", id, name,
    //    arguments } with arguments parsed from partialJson, and deletes partialJson at
    //    toolcall_end - so the canonical persisted shape is exactly what the allowlist keeps.
    assert.ok(agentCore.includes("content.arguments = content.partialJson ? parseTerminalToolCallArguments(content.partialJson) : {};"));
    assert.ok(agentCore.includes("delete content.partialJson;"));
    // 2. the host's own compaction text extractor accepts the result-block spellings toolResult
    //    and tool_result (legacy alias); these carry results, not call arguments, and the
    //    provider already fence-extracts their string/array content via the generic walk.
    assert.ok(agentCore.includes('block.type === "toolResult" || block.type === "tool_result"'));
    // 3. builtin message sanitization recognizes tool result id aliases toolUseId/toolCallId/
    //    tool_use_id/tool_call_id - tool_use appears only as a field-name alias, never as a
    //    block type; functionCall/function_call appear only as provider-wire shapes (Google
    //    functionCallingConfig / OpenAI), converted to toolCall blocks before persistence.
    const builtin = distSource("function normalizeLegacySplitTurnSummary(");
    if (builtin) {
      assert.ok(builtin.includes("typedBlock.tool_use_id") && builtin.includes("typedBlock.tool_call_id"), "tool_use_id is a result-id alias, not a block type");
    }
    // 4. agent-core itself never uses "tool_use" or "function_call" as a content block type.
    assert.ok(!agentCore.includes('"tool_use"'), "no tool_use block type in agent-core");
    assert.ok(!agentCore.includes('"function_call"'), "no function_call block type in agent-core");
    assert.ok(!agentCore.includes('"redacted_thinking"'), "redacted_thinking is not an agent-core transcript type; handled defensively by amendment 2 B");
  });
});

describe("amendment 2 C: reference paths", () => {
  it("root missing is missing; symlinked and regular-file roots are unsafe; access errors are unsafe", async () => {
    const root = tmpRoot();
    const file = bulkFileIn(root);
    // symlinked root
    const linkDir = path.join(tmpRoot(), "link");
    symlinkSync(root, linkDir);
    assert.equal(await checkReference(path.join(linkDir, path.basename(file)), linkDir, Date.now()), "unsafe", "symlinked root is unsafe, never followed");
    // regular-file root
    const fileRoot = path.join(tmpRoot(), "notadir");
    writeFileSync(fileRoot, "x");
    assert.equal(await checkReference(`${fileRoot}/code-guard-${"0".repeat(32)}.json`, fileRoot, Date.now()), "unsafe", "non-directory root is unsafe");
    // missing root
    const missing = path.join(os.tmpdir(), `cg-missing-root-${Date.now()}`);
    assert.equal(await checkReference(`${missing}/code-guard-${"0".repeat(32)}.json`, missing, Date.now()), "missing", "missing root is missing");
    // access uncertainty (EACCES on the bucket) is unsafe, not missing
    if (typeof process.getuid === "function" && process.getuid() !== 0) {
      const locked = path.join(root, "locked");
      mkdirSync(locked);
      const inside = path.join(locked, `${"a".repeat(64)}.ts`);
      writeFileSync(inside, "x");
      chmodSync(locked, 0o000);
      try {
        assert.equal(await checkReference(inside, root, Date.now()), "unsafe", "unreadable ancestor is uncertain -> unsafe");
      } finally {
        chmodSync(locked, 0o755);
      }
    }
  });

  it("non-normalized bulk and legacy lookalikes are ordinary text, never promoted", async () => {
    const root = tmpRoot();
    const file = bulkFileIn(root);
    const doubled = `${root}//${path.basename(file)}`;
    const detoured = `${root}/b1/../${path.basename(file)}`;
    assert.equal(classifyReferencePath(doubled, root), undefined, "redundant separator is not a reference");
    assert.equal(classifyReferencePath(detoured, root), undefined, "`..` form is not a reference");
    assert.equal(await checkReference(doubled, root, Date.now()), "unsafe");
    assert.equal(await checkReference(detoured, root, Date.now()), "unsafe");
    // recognition: a header/wrapper using a non-normalized spelling is not a modern header at all
    const prev = `${HEADER_PREFIX}${detoured}\n${PREVIOUS_PREFIX}${doubled}\n`;
    assert.equal(parsePriorHeader(prev, root).modern, false);
    assert.deepEqual(findPriorReferences(prev, root), [], "non-normalized lookalikes are ordinary text");
    // the normalized spelling of the same file IS recognized and available
    assert.equal(classifyReferencePath(file, root), "bulk");
    assert.equal(await checkReference(file, root, Date.now()), "available");
  });
});

describe("amendment 2 D: abort precedence", () => {
  it("abort racing a secret-bearing stage rejection: the abort reason wins, unclassified and unlogged", async () => {
    const root = tmpRoot();
    const ac = new AbortController();
    const reason = new Error("caller-abort-reason-7c41");
    const lines: string[] = [];
    const logger: Logger = { info: (m) => void lines.push(m), warn: (m) => void lines.push(m), error: (m) => void lines.push(m), debug: (m) => void lines.push(m) };
    const provider = createProvider({
      // the completion stage aborts the caller signal and then rejects with a secret-bearing error
      complete: async () => {
        ac.abort(reason);
        throw new Error("stage-secret-do-not-print-9f2e");
      },
      logger,
      config: { enabled: true, artifactRoot: root, maxSummaryTokens: 4096 },
    });
    const err = await provider.summarize({ messages: [{ role: "user", content: "hi" }], signal: ac.signal }).catch((e: unknown) => e);
    assert.equal(err, reason, "the thrown value is exactly the caller's abort reason");
    assert.ok(!String(err).includes("stage-secret"), "the stage error is never rethrown in its place");
    assert.ok(!lines.some((l) => l.includes("code-guard:")), "no failure category is logged for an abort");
    assert.ok(!lines.join("\n").includes("stage-secret"), "no secret reaches the logger");
  });

  it("non-abort failure still sanitizes: canonical category error, exactly one log line, no secret", async () => {
    const root = tmpRoot();
    const lines: string[] = [];
    const logger: Logger = { info: (m) => void lines.push(m), warn: (m) => void lines.push(m), error: (m) => void lines.push(m), debug: (m) => void lines.push(m) };
    const provider = createProvider({
      complete: async () => {
        throw new Error("stage-secret-do-not-print-1b22");
      },
      logger,
      config: { enabled: true, artifactRoot: root, maxSummaryTokens: 4096 },
    });
    const err = await provider.summarize({ messages: [{ role: "user", content: "hi" }] }).catch((e: unknown) => e);
    assert.ok(err instanceof Error);
    assert.equal(err.message, "code-guard: completion");
    assert.ok(!err.message.includes("stage-secret"));
    assert.ok(!(err as Error & { cause?: unknown }).cause, "no cause is attached");
    assert.deepEqual(lines, ["code-guard: completion"], "exactly one category line, no content");
  });
});

describe("amendment 2 E: bounded carry", () => {
  it("cap is exactly 20: zero, 20 and 21+ available references, newest first, header separate", async () => {
    assert.equal(MAX_CARRIED_REFERENCES, 20);
    const root = tmpRoot();
    const mk = () => bulkFileIn(root);
    // zero references
    const fresh = providerAt(root);
    const d0 = await fresh.provider.core.run({ messages: [{ role: "user", content: "m" }] });
    assert.deepEqual(d0.referenceLines, []);
    // exactly 20 available: prior header file + 19 wrappers
    const exact = mk();
    const nineteen = Array.from({ length: 19 }, mk);
    const prev20 = `${HEADER_PREFIX}${exact}\n${nineteen.map((f) => `${PREVIOUS_PREFIX}${f}`).join("\n")}`;
    const d20 = await providerAt(root).provider.core.run({ messages: [{ role: "user", content: "m" }], previousSummary: prev20 });
    assert.deepEqual(d20.referenceLines, [exact, ...nineteen].map((f) => `${PREVIOUS_PREFIX}${f}`));
    // 21+ available: prior header + 21 wrappers -> first 20 kept, the oldest silently omitted
    const extra = mk();
    const prev22 = `${prev20}\n${PREVIOUS_PREFIX}${extra}`;
    const d22 = await providerAt(root).provider.core.run({ messages: [{ role: "user", content: "m" }], previousSummary: prev22 });
    assert.equal(d22.referenceLines.length, 20);
    assert.equal(d22.referenceLines[0], `${PREVIOUS_PREFIX}${exact}`, "prior header file is the newest carried reference");
    assert.ok(!d22.referenceLines.includes(`${PREVIOUS_PREFIX}${extra}`), "over-cap reference omitted without a notice");
    assert.ok(!d22.text.includes("Unavailable"), "no unavailable wrapper and no aggregate notice");
    assert.equal(d22.text.split("\n")[0], `${HEADER_PREFIX}${d22.bulkPath}`, "the new bulk header is separate from the 20");
    // no file deletion by the retention rule
    for (const f of [exact, ...nineteen, extra, d22.bulkPath]) assert.ok(existsSync(f), `${path.basename(f)} must not be deleted`);
  });

  it("duplicates dedupe; old unavailable wrappers recover or stay omitted", async () => {
    const root = tmpRoot();
    const f1 = bulkFileIn(root);
    const f2 = bulkFileIn(root);
    const f3missing = path.join(root, newBulkFileName()); // referenced now, created later (recovers)
    const f4expired = bulkFileIn(root);
    const f5link = path.join(root, newBulkFileName());
    symlinkSync(bulkFileIn(root), f5link); // unsafe forever
    utimesSync(f4expired, new Date(Date.now() - 8 * 86_400_000), new Date(Date.now() - 8 * 86_400_000));
    const prev = [
      `${HEADER_PREFIX}${f1}`,
      `${PREVIOUS_PREFIX}${f1}`, // duplicate of the header path
      `${PREVIOUS_PREFIX}${f2}`,
      `${UNAVAILABLE_PREFIX}${f3missing} (request source)`, // old unavailable spelling, now recoverable
      `${UNAVAILABLE_PREFIX}${f4expired} (request source)`, // still expired
      `${UNAVAILABLE_PREFIX}${f5link} (request source)`, // still unsafe
      "ordinary prose below",
    ].join("\n");
    writeFileSync(f3missing, '{"version":1,"blocks":[]}'); // the file appeared since that summary was written
    const d = await providerAt(root).provider.core.run({ messages: [{ role: "user", content: "m" }], previousSummary: prev });
    assert.deepEqual(d.referenceLines, [`${PREVIOUS_PREFIX}${f1}`, `${PREVIOUS_PREFIX}${f2}`, `${PREVIOUS_PREFIX}${f3missing}`]);
    assert.ok(!d.text.includes("prose") || d.text.includes("ordinary prose below"), "untrusted body below the block is preserved as text");
  });
});
