import { toolCallPath, type ExtractionResult } from "./extract.ts";
import { findPlaceholders } from "./placeholder.ts";
import type { AgentMessage, Block, GuardConfig } from "./types.ts";

export function messageText(m: AgentMessage): string {
  if (typeof m.content === "string") return m.content;
  if (!Array.isArray(m.content)) return "";
  const parts: string[] = [];
  const walk = (blocks: Block[]) => {
    for (const b of blocks) {
      if (!b || typeof b !== "object") continue;
      if (b.type === "text" && typeof b["text"] === "string") parts.push(b["text"] as string);
      else if (b.type !== "toolCall" && b.type !== "thinking") {
        const inner = b["content"];
        if (typeof inner === "string") parts.push(inner);
        else if (Array.isArray(inner)) walk(inner as Block[]);
      }
    }
  };
  walk(m.content);
  return parts.join("\n");
}

function stringLeaves(v: unknown, out: string[], depth = 0): void {
  if (depth > 4) return;
  if (typeof v === "string") out.push(v);
  else if (Array.isArray(v)) for (const x of v) stringLeaves(x, out, depth + 1);
  else if (v && typeof v === "object") for (const x of Object.values(v)) stringLeaves(x, out, depth + 1);
}

function pathMatches(value: string, src: string): boolean {
  if (value === src) return true;
  if (value.length >= 3 && src.endsWith("/" + value.replace(/^\.\//, ""))) return true;
  if (src.length >= 3 && value.endsWith("/" + src.replace(/^\.\//, ""))) return true;
  return false;
}

function mentions(text: string, src: string): boolean {
  if (text.includes(src)) return true;
  const base = src.split("/").pop() ?? "";
  if (base.length < 4 || !base.includes(".")) return false;
  const esc = base.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(^|[^A-Za-z0-9_.-])${esc}($|[^A-Za-z0-9_-])`).test(text);
}

/**
 * "Active" blocks (must survive summarisation and are re-inlined when small). A block is active when ANY of:
 *  (a) one of its placeholders sits in the last `activeMessages` messages;
 *  (b) it is in, or its source path is mentioned by, the latest user message;
 *  (c) its source path equals a string argument of a toolCall in the last `activeMessages` messages.
 * Capped at `maxActiveBlocks`, most recently touched first (user-referenced blocks rank highest).
 */
export function computeActive(ex: ExtractionResult, cfg: Pick<GuardConfig, "activeMessages" | "maxActiveBlocks">): Set<string> {
  const msgs = ex.messages;
  const n = msgs.length;
  const from = Math.max(0, n - cfg.activeMessages);
  const score = new Map<string, number>();
  const bump = (sha8: string, s: number) => {
    if (s > (score.get(sha8) ?? -2)) score.set(sha8, s);
  };

  for (const o of ex.occurrences) if (o.messageIndex >= from) bump(o.sha8, o.messageIndex);

  let lastUser = -1;
  for (let i = n - 1; i >= 0; i--) if ((msgs[i] as AgentMessage).role === "user") { lastUser = i; break; }
  if (lastUser >= 0) {
    const text = messageText(msgs[lastUser] as AgentMessage);
    for (const p of findPlaceholders(text)) if (ex.registry.has(p.sha8)) bump(p.sha8, n + 1);
    for (const meta of ex.registry.values()) if (meta.src && mentions(text, meta.src)) bump(meta.sha8, n + 1);
  }

  for (let i = from; i < n; i++) {
    const m = msgs[i] as AgentMessage;
    if (m.role !== "assistant" || !Array.isArray(m.content)) continue;
    for (const b of m.content) {
      if (!b || b.type !== "toolCall") continue;
      const leaves: string[] = [];
      stringLeaves(b["arguments"], leaves);
      const p = toolCallPath(b["arguments"]);
      if (p) leaves.push(p);
      for (const meta of ex.registry.values()) {
        if (meta.src && leaves.some((v) => v.length < 4096 && pathMatches(v, meta.src as string))) bump(meta.sha8, i);
      }
    }
  }

  return new Set(
    [...score.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, cfg.maxActiveBlocks)
      .map(([k]) => k),
  );
}
