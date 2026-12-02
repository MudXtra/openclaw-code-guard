import { bodyOf, parseFences } from "./fences.ts";
import { sha256Hex } from "./artifacts.ts";
import type { AgentMessage, Block } from "./types.ts";

/** One fenced-code occurrence. Duplicates of the same body are separate occurrences. */
export interface CodeBlock {
  /** Exact fence info string (text after the opening fence, trimmed). */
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

export function normalizeMessages(raw: unknown[]): AgentMessage[] {
  return raw.map((m) => {
    if (m && typeof m === "object") return m as AgentMessage;
    return { role: "unknown", content: String(m) };
  });
}

export function blockMarker(oneBasedIndex: number): string {
  return `[[CODE-GUARD-BLOCK:${oneBasedIndex}]]`;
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
  const startCount = blocks.length;
  let out = "";
  let last = 0;
  for (let k = 0; k < spans.length; k++) {
    const s = spans[k]!;
    out += text.slice(last, s.start);
    const body = bodyOf(text, s);
    blocks.push({ info: s.info, body, sha256: sha256Hex(body), sourceMessageIndex });
    out += blockMarker(startCount + k + 1);
    last = s.end;
  }
  return out + text.slice(last);
}

/**
 * Reduce one message content: string content and `text` blocks are fence-extracted; nested
 * `content` of non-toolCall/non-thinking blocks is walked recursively. Tool-call arguments and
 * thinking blocks are never inspected, so their content is left unchanged.
 */
function reduceContent(content: string | Block[] | undefined, messageIndex: number, blocks: CodeBlock[]): string | Block[] | undefined {
  if (typeof content === "string") return replaceFences(content, messageIndex, blocks);
  if (!Array.isArray(content)) return content;
  const out: Block[] = [];
  for (const b of content) {
    if (b && typeof b === "object") {
      if (b.type === "text" && typeof b["text"] === "string") {
        out.push({ ...b, text: replaceFences(b["text"] as string, messageIndex, blocks) });
        continue;
      }
      const inner = b["content"];
      if (b.type !== "toolCall" && b.type !== "thinking" && (typeof inner === "string" || Array.isArray(inner))) {
        out.push({ ...b, content: reduceContent(inner as string | Block[], messageIndex, blocks) });
        continue;
      }
    }
    out.push(b as Block);
  }
  return out;
}

/**
 * Pure extraction (no fs): collect fenced code from previousSummary first, then from every
 * message, in encounter order. The reduced forms carry `[[CODE-GUARD-BLOCK:<n>]]` markers whose
 * index refers to the single bulk file built from `blocks`.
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
