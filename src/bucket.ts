import path from "node:path";
import { sha256Hex } from "./artifacts.ts";
import { findPlaceholders } from "./placeholder.ts";
import type { AgentMessage } from "./types.ts";

const SAFE_BUCKET = /^[A-Za-z0-9._-]{1,64}$/;

/**
 * The provider is not told the session key, so the artifact bucket is, in order:
 *  1. config `sessionBucket` (sanitised),
 *  2. the bucket directory named by an `artifact=` pointer in `previousSummary` under `root`
 *     (keeps one bucket per session across repeated compactions),
 *  3. `s-<first 16 hex of sha256(first message identity)>` where identity is the first message's
 *     id/timestamp/role plus the first 256 chars of its text.
 * Artifacts are content-addressed, so a different bucket only costs duplicate storage.
 */
export function deriveBucket(opts: {
  configured?: string;
  root: string;
  previousSummary?: string;
  messages: AgentMessage[];
}): string {
  if (opts.configured) {
    const b = opts.configured.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 64);
    if (SAFE_BUCKET.test(b) && b !== "." && b !== "..") return b;
  }
  if (opts.previousSummary) {
    for (const p of findPlaceholders(opts.previousSummary)) {
      if (!p.artifact) continue;
      const rel = path.relative(opts.root, p.artifact);
      const first = rel.split(path.sep)[0];
      if (first && !rel.startsWith("..") && SAFE_BUCKET.test(first)) return first;
    }
  }
  const m = opts.messages[0];
  const text =
    typeof m?.content === "string"
      ? m.content
      : Array.isArray(m?.content)
        ? m.content.map((b) => (typeof b["text"] === "string" ? (b["text"] as string) : "")).join("")
        : "";
  const ident = JSON.stringify([m?.["id"] ?? null, m?.["timestamp"] ?? null, m?.role ?? null, text.slice(0, 256)]);
  return "s-" + sha256Hex(ident).slice(0, 16);
}
