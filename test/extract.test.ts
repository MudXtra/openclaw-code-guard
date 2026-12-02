import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { sha256Hex } from "../src/artifacts.ts";
import { extractCode, normalizeMessages } from "../src/extract.ts";
import type { AgentMessage } from "../src/types.ts";

describe("extractCode (option 2)", () => {
  it("encounter order: previousSummary first, then messages and their blocks in input order", () => {
    const messages = [
      { role: "user", content: "pre\n```js\na();\n```\nmid\n```js\nb();\n```\npost" },
      { role: "assistant", content: [{ type: "text", text: "t\n```md\nc\n```" }] },
    ];
    const ex = extractCode(messages, "```py\nold()\n```");
    assert.equal(ex.blocks.length, 4);
    assert.deepEqual(
      ex.blocks.map((b) => [b.info, b.body, b.sourceMessageIndex]),
      [
        ["py", "old()", -1],
        ["js", "a();", 0],
        ["js", "b();", 0],
        ["md", "c", 1],
      ],
    );
    assert.equal(ex.reducedPreviousSummary, "[[CODE-GUARD-BLOCK:1]]");
    assert.equal(ex.reducedMessages[0]!.content, "pre\n[[CODE-GUARD-BLOCK:2]]\nmid\n[[CODE-GUARD-BLOCK:3]]\npost");
    assert.equal((ex.reducedMessages[1]!.content as Array<Record<string, unknown>>)[0]!["text"], "t\n[[CODE-GUARD-BLOCK:4]]");
  });

  it("tool-call arguments and thinking blocks are not inspected; nested tool-result content is", () => {
    const msg: AgentMessage = {
      role: "assistant",
      content: [
        { type: "toolCall", id: "t1", name: "read", arguments: { code: "```\nx\n```" } },
        { type: "thinking", text: "```\nthink\n```" },
        { type: "toolResult", toolCallId: "t1", content: [{ type: "text", text: "```\nresult\n```" }] },
      ],
    };
    const ex = extractCode([msg], undefined);
    assert.equal(ex.blocks.length, 1);
    assert.equal(ex.blocks[0]!.body, "result");
    const c = ex.reducedMessages[0]!.content as Array<Record<string, unknown>>;
    assert.deepEqual(c[0], msg.content![0], "toolCall block untouched (arguments never scanned)");
    assert.equal(c[1]!["text"], "```\nthink\n```", "thinking block untouched");
    assert.equal((c[2]!["content"] as Array<Record<string, unknown>>)[0]!["text"], "[[CODE-GUARD-BLOCK:1]]");
  });

  it("duplicate bodies are separate occurrences with the same sha256", () => {
    const ex = extractCode([{ role: "user", content: "```\nsame\n```\nand\n```\nsame\n```" }], undefined);
    assert.equal(ex.blocks.length, 2);
    assert.equal(ex.blocks[0]!.sha256, sha256Hex("same"));
    assert.equal(ex.blocks[1]!.sha256, ex.blocks[0]!.sha256);
    assert.equal(ex.reducedMessages[0]!.content, "[[CODE-GUARD-BLOCK:1]]\nand\n[[CODE-GUARD-BLOCK:2]]");
  });

  it("unknown content is left unchanged and the message object is reused", () => {
    const msg: AgentMessage = { role: "user", content: "plain text, no fences" };
    const ex = extractCode([msg], undefined);
    assert.strictEqual(ex.reducedMessages[0], msg);
  });

  it("normalizeMessages wraps non-object entries", () => {
    const out = normalizeMessages([null, "hi", { role: "user", content: "x" }]);
    assert.deepEqual(out, [{ role: "unknown", content: "null" }, { role: "unknown", content: "hi" }, { role: "user", content: "x" }]);
  });

  it("CRLF and Unicode bodies survive exactly", () => {
    const ex = extractCode([{ role: "user", content: "```ts\r\nconst a = 1;\r\nconst b = 2;\r\n```\nnext\n```\nhéllo 🌍\n```" }], undefined);
    assert.equal(ex.blocks[0]!.body, "const a = 1;\r\nconst b = 2;");
    assert.equal(ex.blocks[1]!.body, "héllo 🌍");
  });
});
