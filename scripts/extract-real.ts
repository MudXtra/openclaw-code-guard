/**
 * Read-only extraction of REAL agent transcript windows into the gitignored corpus/real/.
 *
 *  - Sources: ~/.openclaw/agents/<agent>/agent/openclaw-agent.sqlite (table transcript_events; rows are plain JSON
 *    or zstd). Override the directory with
 *    CODE_GUARD_AGENTS_DIR. Databases are opened `mode=ro&immutable=1` (no -wal/-shm access, nothing is written).
 *  - Only the agents you name are read: --agents a,b,c or CODE_GUARD_AGENTS=a,b,c (required; there is no default,
 *    so no agent's transcripts are read by accident). Sessions active in the last 3 h are skipped.
 *  - Only LLM-visible fields are kept (role, content blocks, toolCallId, toolName). Thinking text, signatures,
 *    base64 images, provider metadata and timestamps are dropped.
 *  - Every kept string goes through scripts/scrub.ts; the result is scanned independently; a window with any
 *    remaining secret-like hit is NOT written. The run exits non-zero if the final re-scan of corpus/real finds anything.
 *
 * Usage: node scripts/extract-real.ts --agents a,b,c [--per-agent 4] [--max 18]
 */
import { existsSync, mkdirSync, readdirSync, unlinkSync, writeFileSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { zstdDecompressSync } from "node:zlib";
import { parseFences } from "../src/fences.ts";
import { scanForSecrets, scrubValue } from "./scrub.ts";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const OUT = path.join(REPO, "corpus/real");
const AGENTS_DIR = process.env["CODE_GUARD_AGENTS_DIR"] ?? path.join(os.homedir(), ".openclaw/agents");
const args = process.argv.slice(2);
const AGENTS = (args.includes("--agents") ? (args[args.indexOf("--agents") + 1] ?? "") : (process.env["CODE_GUARD_AGENTS"] ?? ""))
  .split(",")
  .map((a) => a.trim())
  .filter((a) => /^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(a));
if (AGENTS.length === 0) {
  console.error("extract-real: name the agents to read with --agents a,b,c or CODE_GUARD_AGENTS=a,b,c");
  process.exit(2);
}
const argNum = (flag: string, d: number) => {
  const i = args.indexOf(flag);
  return i >= 0 ? Number(args[i + 1]) : d;
};
const PER_AGENT = argNum("--per-agent", 4);
const POOL_PER_AGENT = 16;
const MAX_TOTAL = argNum("--max", 18);
const WINDOW = 36;
const STEP = 9;
const MAX_WINDOW_CHARS = 350_000;
const MAX_BLOCK_CHARS = 150_000;
const SKIP_RECENT_MS = 3 * 3600 * 1000;

type Json = Record<string, unknown>;
interface Msg {
  role: string;
  content: unknown;
  toolCallId?: string;
  toolName?: string;
  seq: number;
  gapBefore: boolean;
}

function eventJson(r: { event_json: string | null; event_zstd: Uint8Array | null }): Json | undefined {
  try {
    const s = r.event_json ?? (r.event_zstd ? zstdDecompressSync(r.event_zstd).toString("utf8") : undefined);
    return s ? (JSON.parse(s) as Json) : undefined;
  } catch {
    return undefined;
  }
}

function cleanBlock(b: unknown): unknown {
  if (!b || typeof b !== "object") return b;
  const x = b as Json;
  switch (x["type"]) {
    case "text":
      return { type: "text", text: String(x["text"] ?? "") };
    case "thinking":
      return { type: "thinking", thinking: "[reasoning omitted]" };
    case "image":
      return { type: "image", data: "AAAA", mimeType: x["mimeType"] ?? "image/png" };
    case "toolCall":
      return { type: "toolCall", id: x["id"], name: x["name"], arguments: x["arguments"] };
    default: {
      const out: Json = {};
      for (const [k, v] of Object.entries(x)) if (!/signature|encrypted|data$/i.test(k)) out[k] = v;
      return out;
    }
  }
}

function toMessage(ev: Json, seq: number, gapBefore: boolean): Msg | undefined {
  const m = ev["message"] as Json | undefined;
  if (ev["type"] !== "message" || !m) return undefined;
  const role = m["role"];
  if (role !== "user" && role !== "assistant" && role !== "toolResult") return undefined;
  const content = typeof m["content"] === "string" ? m["content"] : Array.isArray(m["content"]) ? (m["content"] as unknown[]).map(cleanBlock) : "";
  const out: Msg = { role: role as string, content, seq, gapBefore };
  if (typeof m["toolCallId"] === "string") out.toolCallId = m["toolCallId"];
  if (typeof m["toolName"] === "string") out.toolName = m["toolName"];
  return out;
}

function textOf(m: Msg): string {
  if (typeof m.content === "string") return m.content;
  const parts: string[] = [];
  for (const b of m.content as Json[]) if (b && typeof b === "object" && typeof b["text"] === "string") parts.push(b["text"] as string);
  return parts.join("\n");
}

interface Window {
  agent: string;
  session: string;
  start: number;
  end: number;
  msgs: Msg[];
  blocks: number;
  features: Set<string>;
  chars: number;
  previousSummary?: string;
}

function featuresOf(text: string): string[] {
  const f: string[] = [];
  if (/````/.test(text)) f.push("4-backtick");
  if (/^[ \t]{0,3}~~~/m.test(text)) f.push("tilde");
  if (/\r\n/.test(text)) f.push("crlf");
  if (/^[ \t]{1,3}```/m.test(text)) f.push("indented");
  if (/^\s*([-*]|\d+\.)\s+```/m.test(text) || /^\s{2,}```/m.test(text)) f.push("list");
  if (/^```diff/m.test(text)) f.push("diff");
  if (/[一-鿿\u{1F300}-\u{1FAFF}]/u.test(text)) f.push("unicode");
  const spans = parseFences(text);
  if (spans.some((s) => !s.closed)) f.push("unterminated");
  if (spans.some((s) => s.fenceLen >= 4)) f.push("long-fence");
  return f;
}

function windows(agent: string, session: string, msgs: Msg[], compactions: { seq: number; summary: string }[]): Window[] {
  const out: Window[] = [];
  for (let i = 0; i + 12 <= msgs.length; i += STEP) {
    const slice = msgs.slice(i, i + WINDOW);
    if (slice.slice(1).some((m) => m.gapBefore)) continue;
    let chars = 0;
    let big = false;
    let blocks = 0;
    const feats = new Set<string>();
    for (const m of slice) {
      const t = textOf(m);
      chars += t.length;
      if (t.length > MAX_BLOCK_CHARS) big = true;
      if (t.includes("```") || t.includes("~~~")) {
        blocks += parseFences(t).length;
        for (const f of featuresOf(t)) feats.add(f);
      }
    }
    if (big || chars > MAX_WINDOW_CHARS || blocks < 3) continue;
    const first = slice[0]!.seq;
    const prev = [...compactions].reverse().find((c) => c.seq < first);
    const w: Window = { agent, session, start: first, end: slice.at(-1)!.seq, msgs: slice, blocks, features: feats, chars };
    if (prev) w.previousSummary = prev.summary;
    out.push(w);
  }
  return out;
}

function main() {
  mkdirSync(OUT, { recursive: true });
  for (const f of readdirSync(OUT)) if (f.endsWith(".json")) unlinkSync(path.join(OUT, f));
  const chosen: Window[] = [];
  const log: string[] = [];
  const seenFeatures = new Set<string>();

  for (const agent of AGENTS) {
    const file = path.join(AGENTS_DIR, agent, "agent", "openclaw-agent.sqlite");
    if (!existsSync(file)) {
      log.push(`${agent}: no database at ${file}`);
      continue;
    }
    const db = new DatabaseSync(`file:${file}?mode=ro&immutable=1`, { readOnly: true });
    const sessions = db
      .prepare("select session_id, count(*) n, max(created_at) last from transcript_events group by session_id having n >= 40 order by n desc limit 14")
      .all() as { session_id: string; n: number; last: number }[];
    const cands: Window[] = [];
    for (const s of sessions) {
      const lastMs = s.last < 1e12 ? s.last * 1000 : s.last;
      if (Date.now() - lastMs < SKIP_RECENT_MS) {
        log.push(`${agent}/${s.session_id.slice(0, 8)}: skipped (recent activity)`);
        continue;
      }
      const rows = db
        .prepare("select seq, event_json, event_zstd, event_utf8_bytes b from transcript_events where session_id=? order by seq")
        .iterate(s.session_id) as Iterable<{ seq: number; event_json: string | null; event_zstd: Uint8Array | null; b: number | null }>;
      const msgs: Msg[] = [];
      const compactions: { seq: number; summary: string }[] = [];
      let gap = false;
      let n = 0;
      for (const r of rows) {
        if (++n > 12000) break;
        if ((r.b ?? 0) > 400_000) {
          gap = true;
          continue;
        }
        const ev = eventJson(r);
        if (!ev) continue;
        if (ev["type"] === "compaction" && typeof ev["summary"] === "string") compactions.push({ seq: r.seq, summary: ev["summary"] as string });
        const m = toMessage(ev, r.seq, gap);
        if (m) {
          msgs.push(m);
          gap = false;
        }
      }
      cands.push(...windows(agent, s.session_id, msgs, compactions));
    }
    db.close();
    // Greedy: highest feature novelty first, then fence count; non-overlapping per session.
    const picked: Window[] = [];
    const pool = [...cands];
    while (picked.length < POOL_PER_AGENT && pool.length) {
      pool.sort((a, b) => {
        const na = [...a.features].filter((f) => !seenFeatures.has(f)).length;
        const nb = [...b.features].filter((f) => !seenFeatures.has(f)).length;
        return nb * 8 + Math.min(b.blocks, 30) - (na * 8 + Math.min(a.blocks, 30));
      });
      const w = pool.shift()!;
      if (picked.some((p) => p.session === w.session && Math.abs(p.start - w.start) < 400)) continue;
      picked.push(w);
      for (const f of w.features) seenFeatures.add(f);
    }
    log.push(`${agent}: ${sessions.length} sessions scanned, ${cands.length} candidate windows, ${picked.length} picked`);
    chosen.push(...picked);
  }

  let written = 0;
  let rejected = 0;
  const username = process.env["USER"] ?? os.userInfo().username;
  const perAgent = new Map<string, number>();
  for (const w of chosen) {
    if (written >= MAX_TOTAL) break;
    if ((perAgent.get(w.agent) ?? 0) >= PER_AGENT) continue;
    const idMap = new Map<string, string>();
    const anon = (id: unknown): unknown => (typeof id === "string" ? (idMap.get(id) ?? (idMap.set(id, `call_${idMap.size + 1}`), idMap.get(id))) : id);
    const messages = w.msgs.map(({ seq: _s, gapBefore: _g, ...m }) => {
      const out: Record<string, unknown> = { ...m };
      if (typeof out["toolCallId"] === "string") out["toolCallId"] = anon(out["toolCallId"]);
      if (Array.isArray(out["content"])) {
        out["content"] = (out["content"] as Json[]).map((b) => (b && b["type"] === "toolCall" ? { ...b, id: anon(b["id"]) } : b));
      }
      return out;
    });
    const item = {
      id: `real-${w.agent}-${w.session.slice(0, 8)}-${w.start}`,
      source: "real",
      description: `scrubbed window of ${messages.length} messages with ${w.blocks} fenced block(s); features: ${[...w.features].join(", ") || "none"}`,
      ...(w.previousSummary ? { previousSummary: w.previousSummary } : {}),
      messages,
    };
    const scrubbed = scrubValue(item, { username });
    const json = JSON.stringify(scrubbed);
    const hits = scanForSecrets(json.replace(/\\n/g, "\n").replace(/\\"/g, '"'), { username });
    if (hits.length) {
      rejected++;
      log.push(`${item.id}: REJECTED, ${hits.length} secret-like hit(s) remain after scrubbing (${[...new Set(hits.map((h) => h.kind))].join(",")})`);
      if (process.env["CODE_GUARD_DEBUG"]) for (const h of hits.slice(0, 6)) log.push(`    ${h.kind}: ${h.sample}`);
      continue;
    }
    writeFileSync(path.join(OUT, `${item.id}.json`), JSON.stringify(scrubbed, null, 1) + "\n", { mode: 0o600 });
    written++;
    perAgent.set(w.agent, (perAgent.get(w.agent) ?? 0) + 1);
    log.push(`${item.id}: written (${messages.length} msgs, ${w.blocks} blocks, prevSummary=${w.previousSummary ? "yes" : "no"})`);
  }

  // Final independent re-scan of everything on disk.
  let dirty = 0;
  for (const f of readdirSync(OUT)) {
    if (!f.endsWith(".json")) continue;
    const t = readFileSync(path.join(OUT, f), "utf8");
    const hits = scanForSecrets(JSON.parse(t) ? JSON.stringify(JSON.parse(t)).replace(/\\n/g, "\n").replace(/\\"/g, '"') : t, { username });
    if (hits.length) {
      dirty++;
      log.push(`${f}: FINAL SCAN FAILED (${[...new Set(hits.map((h) => h.kind))].join(",")})`);
    }
  }
  console.log(log.join("\n"));
  console.log(`\nreal transcripts written: ${written}, rejected by scan: ${rejected}, failing final scan: ${dirty}`);
  if (dirty > 0 || written === 0) process.exit(1);
}

main();
