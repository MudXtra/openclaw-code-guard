import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { bodyOf, longestFenceRun, parseFences } from "../src/fences.ts";
import { buildFence } from "../src/rehydrate.ts";
import { extractText } from "../src/extract.ts";
import { loadAll } from "./support/corpus.ts";
import { tmpRoot } from "./support/tmp.ts";

describe("buildFence", () => {
  it("length = longest backtick/tilde run + 1 (min 3)", () => {
    assert.match(buildFence("plain", "ts"), /^```ts\nplain\n```$/);
    assert.match(buildFence("a ``` b", "js"), /^````js\n/);
    assert.match(buildFence("~~~~~~ x", "md"), /^`{7}md\n/);
    assert.match(buildFence("``````", ""), /^`{7}\n/);
  });
  it("empty body, CRLF body, info string with src", () => {
    assert.equal(buildFence("", "text"), "```\n```");
    assert.equal(buildFence("a\r\nb", "ts"), "```ts\r\na\r\nb\r\n```");
    assert.equal(buildFence("x", "ts", "/p/a b.ts"), "```ts src=/p/a%20b.ts\nx\n```");
    assert.equal(buildFence("x", "text", "/p/a.ts"), "``` src=/p/a.ts\nx\n```");
  });
});

describe("rehydrated fences re-parse byte-exactly in any surrounding text", () => {
  const root = tmpRoot();
  const contexts: [string, (f: string) => string][] = [
    ["alone", (f) => f],
    ["after prose line", (f) => `Intro:\n${f}\nOutro`],
    ["glued to prose", (f) => `Intro ${f} outro`],
    ["after list marker", (f) => `- ${f}\n- next`],
    ["after 2 spaces", (f) => `  ${f}\ntail`],
    ["CRLF neighbours", (f) => `a\r\n${f}\r\nb`],
    ["blockquote prefix", (f) => `> ${f}`],
  ];
  it("every block body in the corpus, in every context (placement rules applied as in rehydrate())", async () => {
    let n = 0;
    for (const item of loadAll()) {
      const strings: string[] = [];
      for (const m of item.messages as { content?: unknown }[]) {
        if (typeof m.content === "string") strings.push(m.content);
        else if (Array.isArray(m.content)) for (const b of m.content as { type?: string; text?: string }[]) if (b.type === "text" && b.text) strings.push(b.text);
      }
      for (const s of strings) {
        const { registry, occurrences } = await extractText(s, { root, bucket: "rh" });
        for (const o of occurrences) {
          const meta = registry.get(o.sha8)!;
          const fence = buildFence(o.body, meta.lang, meta.src);
          for (const [name, ctx] of contexts) {
            // emulate rehydrate()'s placement: own line at column 0
            const placed = ctx("\u0000").replace(/[ \t]{0,3}\u0000/, (m, off: number, all: string) => {
              const lineStart = all.lastIndexOf("\n", off - 1) + 1;
              const prefix = all.slice(lineStart, off) + m.slice(0, m.length - 1);
              return /^[ \t]{0,3}$/.test(prefix) ? "\u0000" : "\n\u0000";
            });
            const rest = placed.slice(placed.indexOf("\u0000") + 1);
            const text = placed.replace("\u0000", fence + (/^[^\r\n]*\S/.test(rest) ? "\n" : ""));
            const spans = parseFences(text);
            assert.equal(spans.length, 1, `${item.id}/${name}: exactly one fence in ${JSON.stringify(text)}`);
            assert.equal(spans[0]!.closed, true);
            assert.equal(bodyOf(text, spans[0]!), o.body, `${item.id}/${name}: body bytes`);
            assert.ok(spans[0]!.fenceLen >= Math.max(3, longestFenceRun(o.body) + 1));
            n++;
          }
        }
      }
    }
    assert.ok(n > 300, `checked ${n} block/context combinations`);
  });
});
