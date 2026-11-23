import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { bodyOf, countLines, fencesBalanced, longestFenceRun, parseFences } from "../src/fences.ts";

const spans = (t: string) => parseFences(t).map((s) => ({ text: t.slice(s.start, s.end), body: bodyOf(t, s), lang: s.lang, closed: s.closed, len: s.fenceLen, ch: s.fenceChar }));

describe("fence parser (CommonMark line state machine)", () => {
  it("basic backtick fence with info string", () => {
    assert.deepEqual(spans("a\n```ts\nlet x=1;\n```\nb"), [{ text: "```ts\nlet x=1;\n```", body: "let x=1;", lang: "ts", closed: true, len: 3, ch: "`" }]);
  });
  it("4-backtick fence contains a 3-backtick fence", () => {
    const t = "````md\n```js\nx\n```\n````\nafter";
    const s = spans(t);
    assert.equal(s.length, 1);
    assert.equal(s[0]!.body, "```js\nx\n```");
    assert.equal(s[0]!.len, 4);
  });
  it("tilde fences; closer must use the same character and be >= opener length", () => {
    assert.equal(spans("~~~\nfoo\n~~~")[0]!.body, "foo");
    const t = "````\nfoo\n```\nbar\n````";
    assert.equal(spans(t)[0]!.body, "foo\n```\nbar");
    const t2 = "```\na\n~~~\nb\n```";
    assert.equal(spans(t2)[0]!.body, "a\n~~~\nb");
    const t3 = "~~~~x\na\n~~~\nb\n~~~~";
    assert.equal(spans(t3)[0]!.body, "a\n~~~\nb");
  });
  it("unterminated fence runs to end of text and is flagged", () => {
    const s = spans("x\n```py\nprint(1)\n\n");
    assert.equal(s[0]!.closed, false);
    assert.equal(s[0]!.body, "print(1)\n");
    assert.equal(fencesBalanced("```\nnever closed"), false);
    assert.equal(spans("```")[0]!.body, "");
  });
  it("CRLF and lone CR line endings", () => {
    const crlf = "```js\r\na\r\nb\r\n```\r\nend";
    assert.equal(spans(crlf)[0]!.body, "a\r\nb");
    assert.equal(parseFences(crlf)[0]!.eol, "\r\n");
    const cr = "x\r```js\rlet a;\r```\rdone";
    assert.equal(spans(cr)[0]!.body, "let a;");
  });
  it("empty fence, one-blank-line fence and whitespace-only body", () => {
    assert.equal(spans("```\n```")[0]!.body, "");
    assert.equal(spans("```\n\n```")[0]!.body, "");
    assert.equal(spans("```\n   \n```")[0]!.body, "   ");
    assert.equal(spans("```\n\n\n```")[0]!.body, "\n");
  });
  it("0-3 spaces of indentation open a fence, 4 spaces do not", () => {
    assert.equal(parseFences("   ```js\n   x\n   ```").length, 1);
    assert.equal(parseFences("    ```js\n    x\n    ```").length, 0);
    assert.equal(parseFences("\t```js\n\tx\n\t```").length, 0); // tab = 4 columns
  });
  it("closing fence may carry trailing spaces and 0-3 spaces of indent; 4 spaces is body", () => {
    assert.equal(spans("```\na\n```   \nz")[0]!.closed, true);
    assert.equal(spans("```\na\n   ```\nz")[0]!.closed, true);
    const t = "```\na\n    ```\nb\n```";
    assert.equal(spans(t)[0]!.body, "a\n    ```\nb");
  });
  it("backtick info string may not contain backticks; tilde info may", () => {
    assert.equal(parseFences("``` a`b\nx\n```").length, 1); // not an opener; the lone closer-looking line opens an unterminated one
    assert.equal(parseFences("``` a`b\nx\n```")[0]!.closed, false);
    assert.equal(spans("~~~ a`b\nx\n~~~")[0]!.lang, "a`b");
  });
  it("inline triple backticks are not fences", () => {
    assert.equal(parseFences("use ```code``` inline").length, 0);
  });
  it("fences inside list items (content-indented, and on the marker line)", () => {
    const t = "- item\n  ```sh\n  ls\n  ```\n- next";
    const s = spans(t);
    assert.equal(s.length, 1);
    assert.equal(s[0]!.closed, true);
    assert.equal(s[0]!.body, "  ls");
    const t2 = "- ```sh\n  ls\n  ```\ntail";
    assert.equal(spans(t2)[0]!.closed, true);
    const t3 = "1. Install:\n   ```sh\n   npm i\n   ```\n2. Next";
    assert.equal(spans(t3)[0]!.body, "   npm i");
  });
  it("a list item ending (dedent) terminates a fence opened inside it", () => {
    const t = "- a\n  ```\n  code\nnot indented\n```\nmore";
    const s = parseFences(t);
    assert.equal(s[0]!.closed, false);
    assert.equal(s.length, 2); // second fence opens at the later ``` and is itself unterminated
  });
  it("thematic breaks are not list markers", () => {
    assert.equal(parseFences("---\n```\nx\n```").length, 1);
    assert.equal(parseFences("* * *\n```\nx\n```")[0]!.closed, true);
  });
  it("info string and language extraction", () => {
    assert.equal(parseFences("```   JS   \nx\n```")[0]!.lang, "js");
    assert.equal(parseFences('~~~python title="a b"\nx\n~~~')[0]!.info, 'python title="a b"');
    assert.equal(parseFences("```{.rust .numberLines}\nx\n```")[0]!.lang, "{.rust");
  });
  it("byte offsets are exact for multibyte text", () => {
    const t = "前置 🌍\n```ts\nconst 値 = '𝒳';\n```\n後置";
    const [s] = parseFences(t);
    assert.ok(s);
    const buf = Buffer.from(t, "utf8");
    assert.equal(buf.subarray(s.byteStart, s.byteEnd).toString("utf8"), t.slice(s.start, s.end));
    assert.equal(buf.subarray(s.bodyByteStart, s.bodyByteEnd).toString("utf8"), "const 値 = '𝒳';");
  });
  it("blockquote fences are not extracted (documented limitation)", () => {
    assert.equal(parseFences("> ```js\n> x\n> ```").length, 0);
  });
  it("helpers", () => {
    assert.equal(countLines(""), 0);
    assert.equal(countLines("a"), 1);
    assert.equal(countLines("a\nb\r\nc\rd"), 4);
    assert.equal(longestFenceRun("a ``` b ~~~~~ c ``"), 5);
    assert.equal(longestFenceRun("none"), 0);
  });
});

describe("fence parser invariants on generated text", () => {
  // deterministic xorshift
  let seed = 0x2f6e2b1;
  const rnd = () => {
    seed ^= seed << 13; seed >>>= 0; seed ^= seed >>> 17; seed ^= seed << 5; seed >>>= 0;
    return seed / 0x100000000;
  };
  const pool = ["```", "```ts", "````", "~~~", "~~~~js", "  ```", "   ~~~", "    ```", "text line", "", "- item", "  ```sh", "1. one", "> ```", "ünï 🌍 code", "``` x`y", "\t```", "---"];
  const eols = ["\n", "\r\n", "\r"];
  for (let n = 0; n < 300; n++) {
    it(`random #${n}`, () => {
      const lines = Array.from({ length: 1 + Math.floor(rnd() * 14) }, () => pool[Math.floor(rnd() * pool.length)]!);
      const eol = eols[Math.floor(rnd() * 3)]!;
      const text = lines.join(eol) + (rnd() < 0.5 ? eol : "");
      const found = parseFences(text);
      const buf = Buffer.from(text, "utf8");
      let prevEnd = -1;
      for (const s of found) {
        assert.ok(s.start > prevEnd || prevEnd === -1, "spans are ordered and disjoint");
        assert.ok(s.start <= s.bodyStart && s.bodyStart <= s.bodyEnd && s.bodyEnd <= s.end + (s.closed ? 0 : 0), "offset ordering");
        assert.ok(s.end <= text.length);
        assert.equal(buf.subarray(s.byteStart, s.byteEnd).toString("utf8"), text.slice(s.start, s.end));
        assert.equal(buf.subarray(s.bodyByteStart, s.bodyByteEnd).toString("utf8"), text.slice(s.bodyStart, s.bodyEnd));
        if (s.closed) assert.ok(text.slice(s.start, s.end).trimEnd().endsWith(s.fenceChar), "closed span ends with a fence char");
        prevEnd = s.end;
      }
      // Replacing each span by a one-line token and re-scanning leaves no fences.
      let rep = "";
      let last = 0;
      for (const s of found) { rep += text.slice(last, s.start) + "[[X]]"; last = s.end; }
      rep += text.slice(last);
      assert.equal(parseFences(rep).length, 0, "no fences remain after cutting all spans: " + JSON.stringify(text));
    });
  }
});
