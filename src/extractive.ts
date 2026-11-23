import { messageText } from "./active.ts";
import type { ExtractionResult } from "./extract.ts";
import { findPlaceholders } from "./placeholder.ts";
import { truncatePreserving as tp } from "./summarize.ts";

const truncatePreserving = (t: string, max: number) => tp(t, max, false);
import type { AgentMessage, Block, GuardConfig, SummarizeParams } from "./types.ts";

/**
 * Deterministic, model-free summary of the (already placeholder-substituted) transcript.
 *  - user messages: kept (older ones clipped, the latest kept almost whole);
 *  - tool results: observation-masked to a size note + first line + error-like lines;
 *  - assistant prose: TextRank-lite sentence selection plus keyword/identifier bonuses, in original order;
 *  - active code placeholders: always listed so validation + rehydration keep them.
 * Output goes through the same validate/rehydrate path as model output.
 */

const SIGNAL = /\b(decid|chose|will|must|never|always|fix|fail|error|exception|blocked|blocker|because|root cause|todo|next|pending|approved|denied|passed|merged|pushed|commit)\w*/i;
const ERRORISH = /\b(error|fail(?:ed|ure)?|exception|traceback|panic|fatal|denied|refused|timeout|exit code|not found|cannot|unable)\b/i;
const IDENT = /(?:\/[\w.-]+){2,}|\b[0-9a-f]{7,40}\b|\b[A-Za-z_][\w]*(?:[._:][\w]+)+\b|#\d{2,}|\b\d{3,}\b/g;
const STOP = new Set("the a an and or of to in on for with is are was were be been it this that as at by from not but if then so do does did have has had you i we they he she them our your can could would should".split(" "));

function words(s: string): string[] {
  return (s.toLowerCase().match(/[a-z0-9_]{2,}/g) ?? []).filter((w) => !STOP.has(w));
}

export function splitSentences(text: string): string[] {
  const out: string[] = [];
  for (const para of text.split(/\n{2,}/)) {
    for (const line of para.split(/\n/)) {
      const t = line.trim();
      if (!t) continue;
      if (/^([-*+]|\d+[.)]|#{1,6})\s/.test(t)) {
        out.push(t);
        continue;
      }
      for (const s of t.split(/(?<=[.!?])\s+(?=[A-Z0-9\[`(])/)) if (s.trim()) out.push(s.trim());
    }
  }
  return out;
}

/** TextRank over word-overlap similarity. Deterministic: fixed iterations, ties broken by position. */
export function rankSentences(sentences: string[], iterations = 20, damping = 0.85): number[] {
  const n = sentences.length;
  if (n === 0) return [];
  const sets = sentences.map((s) => new Set(words(s)));
  const w: number[][] = Array.from({ length: n }, () => new Array<number>(n).fill(0));
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      const a = sets[i] as Set<string>;
      const b = sets[j] as Set<string>;
      if (a.size < 2 || b.size < 2) continue;
      let common = 0;
      for (const x of a) if (b.has(x)) common++;
      const sim = common / (Math.log(a.size + 1) + Math.log(b.size + 1));
      w[i]![j] = sim;
      w[j]![i] = sim;
    }
  }
  const out = w.map((row) => row.reduce((a, b) => a + b, 0));
  let score = new Array<number>(n).fill(1 / n);
  for (let it = 0; it < iterations; it++) {
    const next = new Array<number>(n).fill((1 - damping) / n);
    for (let i = 0; i < n; i++) {
      for (let j = 0; j < n; j++) {
        const wji = w[j]![i] as number;
        if (wji > 0 && (out[j] as number) > 0) next[i]! += (damping * wji * (score[j] as number)) / (out[j] as number);
      }
    }
    score = next;
  }
  return score;
}

function pickSentences(text: string, budget: number): string {
  const sents = splitSentences(text);
  if (sents.join(" ").length <= budget) return sents.join("\n");
  const rank = rankSentences(sents);
  const max = Math.max(...rank, 1e-9);
  const scored = sents.map((s, i) => {
    const ids = (s.match(IDENT) ?? []).length;
    const bonus = (SIGNAL.test(s) ? 0.5 : 0) + Math.min(ids, 3) * 0.15 + (findPlaceholders(s).length ? 0.6 : 0) + (i === 0 ? 0.3 : 0) + (i === sents.length - 1 ? 0.2 : 0);
    return { i, s, v: (rank[i] as number) / max + bonus };
  });
  scored.sort((a, b) => b.v - a.v || a.i - b.i);
  const chosen: typeof scored = [];
  let used = 0;
  for (const c of scored) {
    if (used + c.s.length + 1 > budget) continue;
    chosen.push(c);
    used += c.s.length + 1;
  }
  chosen.sort((a, b) => a.i - b.i);
  return chosen.map((c) => c.s).join("\n");
}

function toolCalls(m: AgentMessage): string[] {
  if (!Array.isArray(m.content)) return [];
  const out: string[] = [];
  const walk = (bs: Block[]) => {
    for (const b of bs) {
      if (b && typeof b === "object" && b.type === "toolCall") {
        let a = "";
        try {
          a = JSON.stringify(b["arguments"] ?? {});
        } catch {
          a = "{}";
        }
        out.push(`${String(b["name"] ?? "?")} ${a.length > 160 ? `${a.slice(0, 160)}…` : a}`);
      }
    }
  };
  walk(m.content);
  return out;
}

function maskToolResult(m: AgentMessage): string {
  const text = messageText(m);
  const lines = text.split("\n").filter((l) => l.trim());
  const ph = findPlaceholders(text).map((p) => p.raw);
  const err = lines.filter((l) => ERRORISH.test(l)).slice(0, 4).map((l) => (l.length > 200 ? `${l.slice(0, 200)}…` : l));
  const first = (lines[0] ?? "").slice(0, 160);
  const name = typeof m.toolName === "string" ? m.toolName : "tool";
  const parts = [`${name} result (${text.length} chars, ${lines.length} lines)${first ? `: ${first}` : ""}`];
  for (const e of err) if (e !== lines[0]?.slice(0, 160)) parts.push(`  ! ${e}`);
  if (ph.length) parts.push(`  (${ph.length} code block(s) stored as artifacts)`);
  return parts.join("\n");
}

export interface ExtractiveResult {
  text: string;
  messages: number;
  chars: number;
}

export function summarizeExtractively(
  ex: ExtractionResult,
  params: Pick<SummarizeParams, "customInstructions">,
  cfg: GuardConfig,
  required: Set<string>,
  firstString: Map<string, string>,
): ExtractiveResult {
  const budget = Math.max(1500, Math.floor((cfg.maxSummaryChars || 7500) * 0.85));
  const msgs = ex.messages;
  const lastUser = (() => {
    for (let i = msgs.length - 1; i >= 0; i--) if (msgs[i]!.role === "user") return i;
    return -1;
  })();

  const reqAll: { i: number; t: string }[] = [];
  const progAll: { i: number; t: string }[] = [];
  const errors: string[] = [];
  const calls: string[] = [];
  msgs.forEach((m, i) => {
    if (m.role === "user") {
      const t = messageText(m).trim();
      if (t) reqAll.push({ i, t });
    } else if (m.role === "assistant") {
      for (const c of toolCalls(m)) calls.push(c);
      const t = messageText(m).trim();
      if (t) progAll.push({ i, t });
    } else if (m.role === "toolResult" || m.role === "tool") {
      const masked = maskToolResult(m);
      if (masked.split("\n").some((l) => l.startsWith("  !"))) errors.push(`- [${i}] ${truncatePreserving(masked.replace(/\n\s*/g, " | "), 420)}`);
    }
  });
  const keepLast = <T,>(arr: T[], n: number, note: (k: number) => T) => (arr.length > n ? [note(arr.length - n), ...arr.slice(-n)] : arr);

  const render = (f: number): string => {
    const out: string[] = [];
    if (ex.previousSummary?.trim()) out.push(`## Earlier summary\n${truncatePreserving(ex.previousSummary.trim(), Math.floor(budget * 0.3 * f))}`);
    if (params.customInstructions?.trim()) out.push(`## Instructions carried\n${truncatePreserving(params.customInstructions.trim(), Math.floor(600 * f))}`);
    // The first request states the original goal; pin it, then keep the most recent ones.
    const pinned = reqAll.length > Math.max(2, Math.floor(8 * f)) ? reqAll.slice(0, 1) : [];
    const rest = pinned.length ? reqAll.slice(1) : reqAll;
    const req = [...pinned, ...keepLast(rest, Math.max(2, Math.floor(8 * f)), (k) => ({ i: -1, t: `(${k} middle requests omitted)` }))].map((r) =>
      r.i < 0 ? `- ${r.t}` : `- [${r.i}] ${truncatePreserving(r.t, r.i === lastUser ? Math.floor(1500 * f) : Math.floor(400 * f))}`,
    );
    out.push(`## User requests (oldest to latest)\n${req.join("\n")}`);
    const prog = keepLast(progAll, Math.max(2, Math.floor(12 * f)), (k) => ({ i: -1, t: `(${k} earlier entries omitted)` })).map((r) =>
      r.i < 0 ? `- ${r.t}` : `- [${r.i}] ${pickSentences(r.t, Math.floor(500 * f)).replace(/\n/g, " ")}`,
    );
    out.push(`## Progress and decisions\n${prog.join("\n") || "- none recorded"}`);
    if (errors.length) out.push(`## Errors and blockers seen\n${keepLast(errors, Math.max(1, Math.floor(6 * f)), (k) => `- (${k} earlier omitted)`).join("\n")}`);
    if (calls.length) out.push(`## Recent tool calls\n${[...new Set(calls)].slice(-Math.max(3, Math.floor(10 * f))).map((c) => `- ${c}`).join("\n")}`);
    return out.join("\n\n");
  };
  const activeSection = required.size
    ? "\n\n## Active code (stored outside the conversation)\n" + [...required].map((s) => `- ${firstString.get(s) ?? ""}`).join("\n")
    : "";
  let text = "";
  for (const f of [1, 0.75, 0.5, 0.35, 0.2, 0.1]) {
    text = render(f) + activeSection;
    // Pointers expand when rehydrated (artifact path added), so charge the active list double.
    if (text.length + activeSection.length <= budget) break;
  }
  return { text, messages: msgs.length, chars: text.length };
}
