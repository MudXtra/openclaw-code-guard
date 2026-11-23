/**
 * Generates the committed synthetic adversarial corpus into corpus/synthetic/*.json.
 * Deterministic (no randomness, no clock). Run: node scripts/gen-synthetic.ts
 */
import { mkdirSync, writeFileSync, readdirSync, unlinkSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const out = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../corpus/synthetic");
mkdirSync(out, { recursive: true });
for (const f of readdirSync(out)) if (f.endsWith(".json")) unlinkSync(path.join(out, f));

type Msg = Record<string, unknown>;
const u = (text: string | unknown[]): Msg => ({ role: "user", content: text });
const a = (...blocks: (string | Msg)[]): Msg => ({
  role: "assistant",
  content: blocks.map((b) => (typeof b === "string" ? { type: "text", text: b } : b)),
});
const call = (id: string, name: string, args: Record<string, unknown>): Msg => ({ type: "toolCall", id, name, arguments: args });
const tr = (id: string, name: string, text: string, isError = false): Msg => ({
  role: "toolResult",
  toolCallId: id,
  toolName: name,
  isError,
  content: [{ type: "text", text }],
});
const fence = (lang: string, body: string, ch = "`", n = 3) => `${ch.repeat(n)}${lang}\n${body}\n${ch.repeat(n)}`;

const TS_SMALL = `export function add(a: number, b: number): number {\n  return a + b;\n}\n`;
const TS_MED = [
  "import { readFileSync } from 'node:fs';",
  "",
  "export interface Config { name: string; retries: number }",
  "",
  "export function loadConfig(path: string): Config {",
  "  const raw = JSON.parse(readFileSync(path, 'utf8'));",
  "  if (typeof raw.name !== 'string') throw new Error('name required');",
  "  return { name: raw.name, retries: Number(raw.retries ?? 3) };",
  "}",
].join("\n");
const bigBody = (n: number) =>
  Array.from({ length: n }, (_, i) => `  const value${i} = compute(${i}); // line ${i + 1}`).join("\n");

const items: { id: string; description: string; previousSummary?: string; messages: Msg[] }[] = [];
const add = (id: string, description: string, messages: Msg[], previousSummary?: string) =>
  items.push({ id, description, messages, ...(previousSummary ? { previousSummary } : {}) });

add("01-basic-read-edit", "read then edit with toolCall paths; code in toolResult fences; user follow-up", [
  u("Please make add() reject NaN in /repo/src/math.ts"),
  a("Reading the file.", call("c1", "read", { path: "/repo/src/math.ts" })),
  tr("c1", "read", fence("ts", TS_SMALL.trimEnd())),
  a("Editing now.", call("c2", "edit", { path: "/repo/src/math.ts", oldText: "return a + b;", newText: "if (Number.isNaN(a)) throw new Error('nan');\n  return a + b;" })),
  tr("c2", "edit", "Edited /repo/src/math.ts"),
  u("Also add a test in /repo/test/math.test.ts"),
]);

add("02-nested-four-backtick", "4-backtick markdown fence wrapping a 3-backtick fence", [
  u("Show me how to document the CLI"),
  a("Here is the README snippet:\n\n" + fence("md", "# Usage\n\n" + fence("bash", "tool --flag value\ntool run") + "\n\nDone.", "`", 4)),
  u("Looks good, keep that. Now the second variant:"),
  a(fence("markdown", "Outer\n" + fence("js", "console.log(1)", "`", 4) + "\nafter", "`", 5)),
]);

add("03-tilde-fences", "tilde fences, tilde wrapping backticks, backticks wrapping tildes, unequal closers", [
  u("compare fence styles"),
  a(fence("py", "print('tilde')\nx = '```'", "~")),
  a(fence("sh", "echo '~~~'\nls -la", "`")),
  a("~~~~text\nlong tilde\n~~~\nstill inside (shorter closer ignored)\n~~~~"),
  a("```\nbacktick closer must match char\n~~~\nstill inside\n```"),
]);

add("04-diffs", "unified diffs as fenced blocks in assistant text and toolResult", [
  u("apply the patch to src/a.ts"),
  a("Proposed diff:\n" + fence("diff", "--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1,3 +1,4 @@\n-const x = 1;\n+const x = 2;\n+const y = 3;\n ```trailing fence-looking context```\n export {};")),
  a("", call("c1", "apply_patch", { path: "src/a.ts", input: "*** Begin Patch\n*** End Patch" })),
  tr("c1", "apply_patch", "Applied.\n" + fence("diff", "@@ -10 +10 @@\n-old\n+new")),
  u("now revert the change to src/a.ts"),
]);

add("05-unterminated", "assistant output truncated inside a fence; unterminated fence in a toolResult", [
  u("print the whole file"),
  a("Here it is:\n```ts\nexport const a = 1;\nexport const b = 2;\n// output truncated mid-block"),
  u("continue"),
  a("", call("c1", "exec", { command: "cat big.log" })),
  tr("c1", "exec", "log start\n~~~log\nline1\nline2\n"),
  u("ok what happened?"),
]);

add("06-toolresult-code-many", "several reads; code only in toolResults; later edit of the same path", [
  u("refactor loadConfig in /repo/src/config.ts"),
  a("", call("r1", "read", { path: "/repo/src/config.ts" })),
  tr("r1", "read", "File contents:\n" + fence("ts", TS_MED)),
  a("", call("r2", "read", { path: "/repo/src/util.ts" })),
  tr("r2", "read", fence("ts", "export const noop = () => {};\n")),
  a("", call("r3", "read", { path: "/repo/test/config.test.ts" })),
  tr("r3", "read", fence("ts", "import test from 'node:test';\ntest('x', () => {});\n")),
  a("Plan: validate retries.", call("e1", "edit", { path: "/repo/src/config.ts", oldText: "Number(raw.retries ?? 3)", newText: "clampRetries(raw.retries)" })),
  tr("e1", "edit", "ok"),
]);

add("07-crlf", "Windows line endings inside text and fences", [
  u("here is my file\r\n```csharp\r\npublic class A {\r\n    public int X { get; set; }\r\n}\r\n```\r\nplease review"),
  a("Looks fine.\r\n\r\n```csharp\r\npublic class A {\r\n    public int X { get; init; }\r\n}\r\n```\r\n"),
  u("apply it to A.cs"),
]);

add("08-unicode", "CJK, emoji, astral chars, combining marks, RTL, zero-width in code", [
  u("fix the greeting in /repo/src/i18n.ts"),
  a("", call("c1", "read", { path: "/repo/src/i18n.ts" })),
  tr("c1", "read", fence("ts", "export const 问候 = '你好，世界 🌍';\nexport const naïve = 'cafe\u0301';\nexport const rtl = 'שלום עולם';\nconst zw = 'a\u200bb';\nconst astral = '𝒳𝒴𝒵'; // U+1D4B3..")),
  a("The string uses an astral-plane math script."),
  u("keep the emoji!"),
]);

add("09-indented-fences", "fences indented 1-3 spaces (valid), 4 spaces (indented code, not a fence), tabs", [
  u("review the snippets"),
  a("Step 1:\n   ```js\n   let one = 1;\n   ```\nStep 2:\n  ```js\n  let two = 2;\n   ```\nNot a fence (4 spaces):\n\n    ```js\n    let notFence = 0;\n    ```\n\nTab-indented:\n\t```js\n\tlet tab = 1;\n\t```\nend"),
  u("thanks"),
]);

add("10-empty-and-blank-fences", "empty fence, one-blank-line fence, whitespace-only body", [
  u("empty blocks"),
  a("A:\n```\n```\nB:\n```\n\n```\nC:\n```js\n   \n```\nD: ``` inline ``` text"),
  u("ok"),
]);

add("11-fence-in-list", "fences inside bullet/ordered list items, on the marker line, nested lists", [
  u("explain the steps"),
  a(
    [
      "1. Install:",
      "   ```sh",
      "   npm install",
      "   ```",
      "2. Configure:",
      "   - create the file",
      "     ```json",
      '     {"a": 1}',
      "     ```",
      "   - then run",
      "- ```sh",
      "  npm test",
      "  ```",
      "* * ```py",
      "    print('nested marker')",
      "    ```",
      "tail text",
    ].join("\n"),
  ),
  u("great"),
]);

add("12-placeholder-lookalikes", "user prose contains placeholder look-alikes; real code present too", [
  u("I saw [[CODE:deadbeef lang=js lines=3 src=/x.js]] in an old summary, and also [[CODE:oops and [[CODE:abcdef12 lang=ts]] and [[CODE:12345678 lang=ts lines=2 src=-]]"),
  a("Understood; that text is not special.\n" + fence("ts", "const real = true;")),
  u("What about [[CODE:cafebabe lang=md lines=1 src=-]] now?"),
]);

add("13-large-and-small", "one 200-line block (pointer) and one tiny block (inline) both active", [
  u("look at /repo/big.ts and /repo/small.ts"),
  a("", call("c1", "read", { path: "/repo/big.ts" })),
  tr("c1", "read", fence("ts", "export function big() {\n" + bigBody(200) + "\n}")),
  a("", call("c2", "read", { path: "/repo/small.ts" })),
  tr("c2", "read", fence("ts", "export const small = 1;")),
  a("", call("c3", "edit", { path: "/repo/small.ts", oldText: "= 1", newText: "= 2" })),
  u("now bump small.ts to 3 and summarize big.ts"),
]);

add("14-many-active-blocks", "20 small blocks in the last messages (exceeds maxActiveBlocks)", [
  u("dump the 20 helpers"),
  ...Array.from({ length: 20 }, (_, i) =>
    a(`helper ${i}:\n` + fence("ts", `export const helper${i} = (x: number) => x + ${i};`)),
  ),
  u("which helper adds 7?"),
]);

add("15-info-strings", "attribute-laden info strings, pandoc style, src= in info, unknown languages", [
  u("various info strings"),
  a("~~~python title=\"demo.py\" {.numberLines}\nprint('hi')\n~~~"),
  a("```{.rust .numberLines}\nfn main() {}\n```"),
  a("```ts src=/repo/src/from-info.ts\nexport const fromInfo = 1;\n```"),
  a("```weirdlang-v2+beta\nsome code\n```"),
  a("```   js   \nspaced();\n```"),
]);

add("16-fence-collisions", "bodies containing long backtick/tilde runs (rehydrated fence must be longer)", [
  u("show the markdown generator"),
  a("", call("c1", "read", { path: "/repo/gen.md" })),
  tr(
    "c1",
    "read",
    fence("md", "Use `````` six ticks``````\n~~~~~~ tildes ~~~~~~\n```inner```\n" + fence("js", "x()", "`", 4), "`", 7),
  ),
  u("fix gen.md line 1"),
]);

add("17-duplicate-bodies", "same code read twice (different paths) and pasted by the user", [
  u("read both copies"),
  a("", call("c1", "read", { path: "/repo/a/dup.ts" })),
  tr("c1", "read", fence("ts", TS_SMALL.trimEnd())),
  a("", call("c2", "read", { path: "/repo/b/dup.ts" })),
  tr("c2", "read", fence("ts", TS_SMALL.trimEnd())),
  u("I pasted the same thing:\n" + fence("ts", TS_SMALL.trimEnd())),
]);

add("18-mixed-blocks", "string+array content, images, thinking blocks, unknown block types, toolCall args with fence text", [
  u([{ type: "text", text: "see screenshot" }, { type: "image", data: "AAAA", mimeType: "image/png" }]),
  { role: "assistant", content: [{ type: "thinking", thinking: "```ts\nsecret();\n``` should stay untouched" }, { type: "text", text: "ok" }, { type: "custom_widget", payload: { keep: ["me", 1, null] } }, call("c1", "write", { path: "/repo/out.md", content: "```js\nx()\n```" })] },
  tr("c1", "write", "wrote /repo/out.md"),
  { role: "toolResult", toolCallId: "c9", toolName: "exec", content: [{ type: "text", text: "plain output" }, { type: "tool_result_nested", content: [{ type: "text", text: "nested:\n" + fence("sh", "echo nested") }] }] },
  u("done?"),
]);

add("19-markdown-doc-read", "reading a README that contains many fenced examples", [
  u("summarize README.md"),
  a("", call("c1", "read", { path: "/repo/README.md" })),
  tr(
    "c1",
    "read",
    [
      "# Tool",
      "",
      "Install:",
      "",
      fence("bash", "npm i -g tool"),
      "",
      "Config:",
      "",
      fence("yaml", "name: demo\nretries: 3"),
      "",
      "Docs show fences like this:",
      "",
      fence("md", "```js\nexample()\n```", "`", 4),
      "",
      "License MIT.",
    ].join("\n"),
  ),
  u("Explain the Config part, keep it short"),
]);

add("20-special-paths", "src paths with spaces, brackets, percent signs and unicode", [
  u("edit '/repo/my dir/[id]/page 100%.ts' and /repo/日本語/ファイル.ts"),
  a("", call("c1", "read", { path: "/repo/my dir/[id]/page 100%.ts" })),
  tr("c1", "read", fence("ts", "export default function Page() { return null; }")),
  a("", call("c2", "read", { file_path: "/repo/日本語/ファイル.ts" })),
  tr("c2", "read", fence("ts", "export const 値 = 1;")),
]);

add("21-blockquote-fence", "fence inside a block quote (documented: not extracted)", [
  u("quote this"),
  a("> Here is a quoted snippet:\n> ```js\n> const quoted = 1;\n> ```\n\nand a normal one:\n" + fence("js", "const normal = 2;")),
  u("ok"),
]);

add("22-closers-and-spacing", "closers with trailing spaces, longer closers, 3-space-indented closers, info with spaces", [
  u("odd closers"),
  a("```js   \nlet a = 1;\n```   \nafter\n````\nlet b = 2;\n``````\nafter2\n```\nlet c = 3;\n   ```\nend"),
  u("fine"),
]);

add("23-lone-cr", "old-Mac CR-only line endings", [
  u("cr file:\r```js\rlet cr = 1;\rlet cr2 = 2;\r```\rdone"),
  a("noted"),
]);

add("24-huge-message-truncation", "a 60k-char tool result with placeholders in the middle (prompt truncation)", [
  u("analyse the log in /repo/log.txt"),
  a("", call("c1", "read", { path: "/repo/log.txt" })),
  tr(
    "c1",
    "read",
    "HEAD\n" + "noise line\n".repeat(2500) + fence("ts", "export const middle = 'kept as artifact';") + "\n" + "more noise\n".repeat(2500) + "TAIL",
  ),
  u("what did you find?"),
]);

add("25-previous-summary-with-inline-code", "previousSummary carries a verbatim fence (small active block from a prior round) and prose", [
  u("continue with the validator in /repo/src/validate.ts"),
  a("", call("c1", "read", { path: "/repo/src/validate.ts" })),
  tr("c1", "read", fence("ts", "export const validate = (s: string) => s.length > 0;")),
  u("add a max length of 10"),
], "## Summary\nWe are building a validator.\n\n```ts src=/repo/src/validate.ts\nexport const validate = (s: string) => s.length > 0;\n```\n\nPending: add max length. Not a placeholder: [[CODE:fe00fe00 lang=ts lines=1 src=-]]\n");

add("26-no-code-at-all", "control: transcript with no fences", [
  u("what's the weather like in the codebase?"),
  a("Sunny. No code here."),
  u("great, thanks"),
]);

add("27-assistant-only-short", "single assistant message with a fence", [a("Done:\n" + fence("sh", "git status"))]);

for (const it of items) {
  writeFileSync(path.join(out, `${it.id}.json`), JSON.stringify({ ...it, source: "synthetic" }, null, 1) + "\n");
}
console.log(`wrote ${items.length} synthetic transcripts to ${out}`);
