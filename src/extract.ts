import { bodyOf, parseFences } from "./fences.ts";
import { sha256Hex } from "./artifacts.ts";
import type { AgentMessage, Block, ToolCallBlock } from "./types.ts";

/** One code occurrence (fence body or long tool-call argument). Duplicates are separate occurrences. */
export interface CodeBlock {
  /** Exact fence info string, or `toolCall:<JSON name>.<JSON path>` for a tool-call argument. */
  info: string;
  /** Exact body bytes as a string (UTF-8 round trip via bulk file base64). */
  body: string;
  sha256: string;
  /** Index into the input messages; -1 for previousSummary. */
  sourceMessageIndex: number;
}

export interface Extraction {
  /** Encounter order: previousSummary first, then messages and their blocks in input order. */
  blocks: CodeBlock[];
  /** Messages with every extracted fence replaced by its `[[CODE-GUARD-BLOCK:<n>]]` marker. */
  reducedMessages: AgentMessage[];
  reducedPreviousSummary?: string;
}

/** Tool-call argument strings of at least this many UTF-8 bytes move to the bulk file (rule 2). */
export const MIN_TOOLCALL_ARG_BYTES = 256;

export function normalizeMessages(raw: unknown[]): AgentMessage[] {
  return raw.map((m) => {
    if (m && typeof m === "object") return m as AgentMessage;
    return { role: "unknown", content: String(m) };
  });
}

export function blockMarker(oneBasedIndex: number): string {
  return `[[CODE-GUARD-BLOCK:${oneBasedIndex}]]`;
}

/** Append one block and return the marker that now stands in for it. */
function appendBlock(info: string, body: string, sourceMessageIndex: number, blocks: CodeBlock[]): string {
  blocks.push({ info, body, sha256: sha256Hex(body), sourceMessageIndex });
  return blockMarker(blocks.length); // blocks.length is the 1-based index of the block just appended
}

/**
 * Replace every fence span in `text` with its marker and append the blocks to `blocks`.
 * The marker index is the block's 1-based position in the shared `blocks` array.
 * Unknown content (text outside fences) is left unchanged; unterminated fences are taken
 * conservatively through end of that text field (parser behaviour).
 */
function replaceFences(text: string, sourceMessageIndex: number, blocks: CodeBlock[]): string {
  const spans = parseFences(text);
  if (spans.length === 0) return text;
  let out = "";
  let last = 0;
  for (const s of spans) {
    out += text.slice(last, s.start);
    out += appendBlock(s.info, bodyOf(text, s), sourceMessageIndex, blocks);
    last = s.end;
  }
  return out + text.slice(last);
}

/** `toolCall:` + JSON.stringify(name) + `.` + JSON.stringify(path) - JSON escaping keeps it unambiguous. */
export function toolCallArgInfo(name: string, trail: (string | number)[]): string {
  return `toolCall:${JSON.stringify(name)}.${JSON.stringify(trail)}`;
}

/**
 * Walk a tool-call `arguments` value depth-first (objects in ECMAScript `Object.keys` order, arrays
 * in ascending index order) and replace every string of >= MIN_TOOLCALL_ARG_BYTES UTF-8 bytes with
 * its block marker. Shorter strings, non-string primitives and the overall shape stay unchanged.
 */
function reduceArguments(value: unknown, name: string, trail: (string | number)[], messageIndex: number, blocks: CodeBlock[]): unknown {
  if (typeof value === "string") {
    if (Buffer.byteLength(value, "utf8") < MIN_TOOLCALL_ARG_BYTES) return value;
    return appendBlock(toolCallArgInfo(name, trail), value, messageIndex, blocks);
  }
  if (Array.isArray(value)) return value.map((v, i) => reduceArguments(v, name, [...trail, i], messageIndex, blocks));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value)) {
      out[key] = reduceArguments((value as Record<string, unknown>)[key], name, [...trail, key], messageIndex, blocks);
    }
    return out;
  }
  return value;
}

/**
 * Reasoning block types omitted completely (amendment 2 B): the host transcript spells reasoning
 * as `thinking` (agent-core streaming assembly) and providers additionally surface `reasoning` /
 * `redacted_thinking` forms; every complete block of these types is dropped with all its fields,
 * at top level and nested inside other blocks' content arrays.
 */
const REASONING_BLOCK_TYPES: readonly string[] = ["thinking", "reasoning", "redacted_thinking"];

/**
 * Reduce one block. Reasoning blocks (`thinking`, `reasoning`, `redacted_thinking`) are omitted
 * completely (rule 2, amendment 2 B). A `toolCall` block keeps only
 * `type`, string `id`, string `name` and the reduced `arguments`, so no extra field can leak a
 * removed value back into the serialized prompt. `text` blocks are fence-extracted; other blocks
 * with nested content are walked recursively.
 */
function reduceBlock(b: Block, messageIndex: number, blocks: CodeBlock[]): Block | undefined {
  if (REASONING_BLOCK_TYPES.includes(b.type)) return undefined;
  if (b.type === "toolCall") {
    const name = typeof b["name"] === "string" ? (b["name"] as string) : "";
    const reduced: ToolCallBlock = {
      type: "toolCall",
      ...(typeof b["id"] === "string" ? { id: b["id"] as string } : {}),
      ...(typeof b["name"] === "string" ? { name: b["name"] as string } : {}),
      ...("arguments" in b ? { arguments: reduceArguments(b["arguments"], name, [], messageIndex, blocks) } : {}),
    };
    return reduced;
  }
  if (b.type === "text" && typeof b["text"] === "string") {
    return { ...b, text: replaceFences(b["text"] as string, messageIndex, blocks) };
  }
  const inner = b["content"];
  if (typeof inner === "string" || Array.isArray(inner)) {
    return { ...b, content: reduceContent(inner as string | Block[], messageIndex, blocks) };
  }
  return b;
}

/**
 * Reduce one message content: string content and `text` blocks are fence-extracted; reasoning
 * blocks (`thinking`, `reasoning`, `redacted_thinking`) are dropped at every depth; `toolCall`
 * blocks are reduced to their allowed fields with long arguments extracted; other blocks keep
 * their shape and their nested content is walked recursively.
 */
function reduceContent(content: string | Block[] | undefined, messageIndex: number, blocks: CodeBlock[]): string | Block[] | undefined {
  if (typeof content === "string") return replaceFences(content, messageIndex, blocks);
  if (!Array.isArray(content)) return content;
  const out: Block[] = [];
  for (const b of content) {
    if (!b || typeof b !== "object") {
      out.push(b as Block);
      continue;
    }
    const reduced = reduceBlock(b, messageIndex, blocks);
    if (reduced !== undefined) out.push(reduced);
  }
  return out;
}

/**
 * Pure extraction (no fs): collect fenced code (and long tool-call arguments) from previousSummary
 * first, then from every message, in encounter order. The caller passes the previous summary with
 * its provenance header block already removed (see src/references.ts), so only genuine code and
 * untrusted legacy text remain here. The reduced forms carry `[[CODE-GUARD-BLOCK:<n>]]` markers
 * whose index refers to the single bulk file built from `blocks`.
 */
export function extractCode(rawMessages: unknown[], previousSummary: string | undefined): Extraction {
  const blocks: CodeBlock[] = [];
  const messages = normalizeMessages(rawMessages);
  const extraction: Extraction = { blocks, reducedMessages: [] };
  if (previousSummary !== undefined) {
    extraction.reducedPreviousSummary = replaceFences(previousSummary, -1, blocks);
  }
  const reduced: AgentMessage[] = [];
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i]!;
    const content = reduceContent(m.content, i, blocks);
    reduced.push(content === m.content ? m : { ...m, content });
  }
  extraction.reducedMessages = reduced;
  return extraction;
}
