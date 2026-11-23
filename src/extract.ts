import path from "node:path";
import { artifactPath, extFor, langToken, readVerifiedArtifact, resolveRoot, sha256Hex, writeArtifact } from "./artifacts.ts";
import { deriveBucket } from "./bucket.ts";
import { bodyOf, countLines, parseFences } from "./fences.ts";
import { decodeValue, findPlaceholders, formatPlaceholder, neutralizeLookalikes } from "./placeholder.ts";
import { CodeGuardError, type AgentMessage, type Block, type GuardConfig } from "./types.ts";

export interface ArtifactMeta {
  sha256: string;
  sha8: string;
  lang: string;
  ext: string;
  /** Full info string of the first fence seen with this body. */
  info: string;
  lines: number;
  bytes: number;
  path: string;
  /** Source file path (from the preceding toolCall or the fence info string), when known. */
  src?: string;
}

export interface Occurrence {
  placeholder: string;
  sha8: string;
  /** Index into the input messages; -1 for previousSummary. */
  messageIndex: number;
  /** Exact original block text (opening fence line through closing fence line). */
  original: string;
  /** Exact body (what the artifact stores). */
  body: string;
  /** Offsets of the block within the containing string. */
  start: number;
  end: number;
}

export interface ExtractionResult {
  messages: AgentMessage[];
  previousSummary?: string;
  registry: Map<string, ArtifactMeta>;
  /** Every placeholder string the summarizer may legitimately see/emit. */
  canonical: Set<string>;
  occurrences: Occurrence[];
  bucket: string;
  root: string;
  stats: { blocks: number; artifactsWritten: number; artifactsReused: number; bytes: number; lookalikesNeutralized: number };
}

const PATH_KEYS = ["path", "file_path", "filePath", "file", "filename", "target_file", "notebook_path"];
const PATH_TOOL = /(read|edit|write|patch|view|open|cat)/i;

export function toolCallPath(args: unknown): string | undefined {
  if (!args || typeof args !== "object") return undefined;
  const a = args as Record<string, unknown>;
  for (const k of PATH_KEYS) if (typeof a[k] === "string" && a[k]) return a[k] as string;
  return undefined;
}

export function normalizeMessages(raw: unknown[]): AgentMessage[] {
  return raw.map((m) => {
    if (m && typeof m === "object") return m as AgentMessage;
    return { role: "unknown", content: String(m) };
  });
}

/** Map toolCall id -> source path for read/edit/write-style calls. */
function collectToolPaths(messages: AgentMessage[]): { byId: Map<string, string>; lastBefore: (string | undefined)[] } {
  const byId = new Map<string, string>();
  const lastBefore: (string | undefined)[] = [];
  let lastSingle: string | undefined;
  for (const m of messages) {
    lastBefore.push(lastSingle);
    if (m.role === "assistant" && Array.isArray(m.content)) {
      const paths: string[] = [];
      for (const b of m.content) {
        if (b && b.type === "toolCall") {
          const name = typeof b["name"] === "string" ? (b["name"] as string) : "";
          const p = toolCallPath(b["arguments"]);
          if (p && PATH_TOOL.test(name)) {
            if (typeof b["id"] === "string") byId.set(b["id"] as string, p);
            paths.push(p);
          }
        }
      }
      lastSingle = paths.length === 1 ? paths[0] : undefined;
    }
  }
  return { byId, lastBefore };
}

class Ctx {
  registry = new Map<string, ArtifactMeta>();
  canonical = new Set<string>();
  priorCanonical = new Set<string>();
  occurrences: Occurrence[] = [];
  pending = new Map<string, string>(); // path -> body
  stats = { blocks: 0, artifactsWritten: 0, artifactsReused: 0, bytes: 0, lookalikesNeutralized: 0 };
  readonly root: string;
  readonly bucket: string;
  constructor(root: string, bucket: string) {
    this.root = root;
    this.bucket = bucket;
  }
}

function srcFromInfo(info: string): string | undefined {
  for (const w of info.split(/\s+/)) if (w.startsWith("src=") && w.length > 4) return decodeValue(w.slice(4));
  return undefined;
}

function langFromSpan(info: string, lang: string): string {
  if (!lang || lang.includes("=")) return "text";
  return langToken(lang);
}

/**
 * Resolve pointer-form placeholders from an earlier compaction: verify the artifact on disk, register it,
 * and rewrite to the short canonical form the summarizer sees. Unverifiable ones are left as look-alikes
 * (neutralised later).
 */
async function resolvePointers(text: string, ctx: Ctx): Promise<string> {
  if (!text.includes("[[CODE:")) return text;
  let out = "";
  let last = 0;
  for (const p of findPlaceholders(text)) {
    if (!p.artifact || !p.sha256 || !/^[0-9a-f]{64}$/.test(p.sha256) || p.sha256.slice(0, 8) !== p.sha8) continue;
    const rel = path.relative(ctx.root, p.artifact);
    if (rel.startsWith("..") || path.isAbsolute(rel)) continue;
    const ext = path.extname(p.artifact).slice(1) || "txt";
    if (path.basename(p.artifact) !== `${p.sha256}.${ext}`) continue;
    let body: string;
    try {
      body = await readVerifiedArtifact(p.artifact, p.sha256);
    } catch {
      continue;
    }
    const prev = ctx.registry.get(p.sha8);
    if (prev && prev.sha256 !== p.sha256) throw new CodeGuardError(`sha8 collision on ${p.sha8}`, "sha8-collision");
    const meta: ArtifactMeta = prev ?? {
      sha256: p.sha256,
      sha8: p.sha8,
      lang: p.lang,
      ext,
      info: p.lang === "text" ? "" : p.lang,
      lines: countLines(body),
      bytes: Buffer.byteLength(body, "utf8"),
      path: p.artifact,
      ...(p.src ? { src: p.src } : {}),
    };
    ctx.registry.set(p.sha8, meta);
    const short = formatPlaceholder({ sha8: p.sha8, lang: p.lang, lines: meta.lines, ...(p.src ? { src: p.src } : {}) });
    ctx.canonical.add(short);
    out += text.slice(last, p.index) + short;
    last = p.index + p.raw.length;
  }
  return out + text.slice(last);
}

function transformText(text: string, messageIndex: number, srcHint: string | undefined, ctx: Ctx): string {
  const spans = parseFences(text);
  const isKnown = (p: { raw: string }) => ctx.priorCanonical.has(p.raw);
  const neutral = (seg: string): string => {
    const r = neutralizeLookalikes(seg, isKnown);
    if (r !== seg) ctx.stats.lookalikesNeutralized++;
    return r;
  };
  if (spans.length === 0) return neutral(text);
  let out = "";
  let last = 0;
  for (const s of spans) {
    out += neutral(text.slice(last, s.start));
    const body = bodyOf(text, s);
    const sha = sha256Hex(body);
    const sha8 = sha.slice(0, 8);
    const lang = langFromSpan(s.info, s.lang);
    let meta = ctx.registry.get(sha8);
    if (meta && meta.sha256 !== sha) throw new CodeGuardError(`sha8 collision on ${sha8}`, "sha8-collision");
    const src = srcHint ?? srcFromInfo(s.info);
    if (!meta) {
      const ext = extFor(lang === "text" ? "" : lang);
      meta = {
        sha256: sha,
        sha8,
        lang,
        ext,
        info: s.info,
        lines: countLines(body),
        bytes: Buffer.byteLength(body, "utf8"),
        path: artifactPath(ctx.root, ctx.bucket, sha, ext),
        ...(src ? { src } : {}),
      };
      ctx.registry.set(sha8, meta);
      ctx.pending.set(meta.path, body);
    } else if (!meta.src && src) {
      meta.src = src;
    }
    const placeholder = formatPlaceholder({ sha8, lang: meta.lang, lines: meta.lines, ...(src ? { src } : {}) });
    ctx.canonical.add(placeholder);
    ctx.occurrences.push({ placeholder, sha8, messageIndex, original: text.slice(s.start, s.end), body, start: s.start, end: s.end });
    ctx.stats.blocks++;
    ctx.stats.bytes += meta.bytes;
    out += placeholder;
    last = s.end;
  }
  return out + neutral(text.slice(last));
}

async function transformBlocks(
  content: string | Block[] | undefined,
  messageIndex: number,
  srcHint: string | undefined,
  ctx: Ctx,
): Promise<string | Block[] | undefined> {
  if (typeof content === "string") return transformText(await resolvePointers(content, ctx), messageIndex, srcHint, ctx);
  if (!Array.isArray(content)) return content;
  const out: Block[] = [];
  for (const b of content) {
    if (b && typeof b === "object") {
      if (b.type === "text" && typeof b["text"] === "string") {
        out.push({ ...b, text: transformText(await resolvePointers(b["text"] as string, ctx), messageIndex, srcHint, ctx) });
        continue;
      }
      const inner = b["content"];
      if (b.type !== "toolCall" && b.type !== "thinking" && (typeof inner === "string" || Array.isArray(inner))) {
        out.push({ ...b, content: await transformBlocks(inner as string | Block[], messageIndex, srcHint, ctx) });
        continue;
      }
    }
    out.push(b as Block);
  }
  return out;
}

export async function extractAll(
  rawMessages: unknown[],
  previousSummary: string | undefined,
  cfg: GuardConfig,
): Promise<ExtractionResult> {
  const messages = normalizeMessages(rawMessages);
  const root = resolveRoot(cfg.artifactRoot);
  const bucketOpts: Parameters<typeof deriveBucket>[0] = { root, messages };
  if (cfg.sessionBucket) bucketOpts.configured = cfg.sessionBucket;
  if (previousSummary) bucketOpts.previousSummary = previousSummary;
  const bucket = deriveBucket(bucketOpts);
  const ctx = new Ctx(root, bucket);

  let prev: string | undefined;
  if (previousSummary !== undefined) {
    const resolved = await resolvePointers(previousSummary, ctx);
    ctx.priorCanonical = new Set(ctx.canonical);
    prev = transformText(resolved, -1, undefined, ctx);
  }
  ctx.priorCanonical = new Set(ctx.canonical);

  const { byId, lastBefore } = collectToolPaths(messages);
  const outMessages: AgentMessage[] = [];
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i] as AgentMessage;
    let src: string | undefined;
    if (m.role === "toolResult" || m.role === "tool") {
      src = (typeof m.toolCallId === "string" ? byId.get(m.toolCallId) : undefined) ?? lastBefore[i];
    }
    const content = await transformBlocks(m.content, i, src, ctx);
    outMessages.push(content === m.content ? m : { ...m, content });
  }

  // Persist artifacts (idempotent). A failure here throws before any model call => host falls back.
  for (const [file, body] of ctx.pending) {
    const wrote = await writeArtifact(file, body);
    if (wrote) ctx.stats.artifactsWritten++;
    else ctx.stats.artifactsReused++;
  }

  const result: ExtractionResult = {
    messages: outMessages,
    registry: ctx.registry,
    canonical: ctx.canonical,
    occurrences: ctx.occurrences,
    bucket,
    root,
    stats: ctx.stats,
  };
  if (prev !== undefined) result.previousSummary = prev;
  return result;
}

/** Extract fences from a single string (exported for tests/metrics). Writes artifacts like extractAll. */
export async function extractText(
  text: string,
  opts: { root: string; bucket: string; srcHint?: string },
): Promise<{ text: string; occurrences: Occurrence[]; registry: Map<string, ArtifactMeta> }> {
  const ctx = new Ctx(resolveRoot(opts.root), opts.bucket);
  const out = transformText(text, 0, opts.srcHint, ctx);
  for (const [file, body] of ctx.pending) await writeArtifact(file, body);
  return { text: out, occurrences: ctx.occurrences, registry: ctx.registry };
}
