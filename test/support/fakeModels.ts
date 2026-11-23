import { readdirSync } from "node:fs";
import { readFileSync } from "node:fs";
import path from "node:path";
import { longestFenceRun } from "../../src/fences.ts";
import { placeholderRegex } from "../../src/placeholder.ts";
import type { CompleteFn, CompleteRequest } from "../../src/types.ts";

export type FakeMode =
  | "obedient"
  | "paraphrases-code"
  | "emits-fence"
  | "drops-placeholder"
  | "throws"
  | "hangs-until-abort"
  | "returns-empty"
  | "unbalanced-fence"
  | "alters-placeholder"
  | "hallucinated-placeholder"
  | "malformed-placeholder";

export interface FakeOptions {
  mode: FakeMode;
  /** Mode used from the second call on (defaults to `mode`). */
  retryMode?: FakeMode;
  /** Artifact root used to look up verbatim bodies for emits-fence / paraphrases-code. */
  artifactRoot?: string;
  /** For obedient: keep every visible placeholder ("all") or only MUST KEEP ones ("required"). */
  keep?: "all" | "required";
}

export function findArtifactBody(root: string | undefined, sha8: string): { body: string; lang: string } | undefined {
  if (!root) return undefined;
  try {
    for (const bucket of readdirSync(root)) {
      const dir = path.join(root, bucket);
      for (const f of readdirSync(dir)) {
        if (f.startsWith(sha8) && !f.endsWith(".tmp")) {
          return { body: readFileSync(path.join(dir, f), "utf8"), lang: path.extname(f).slice(1) };
        }
      }
    }
  } catch {
    /* none */
  }
  return undefined;
}

export function promptPlaceholders(req: CompleteRequest): string[] {
  const text = req.messages.map((m) => m.content).join("\n");
  const re = placeholderRegex();
  const seen: string[] = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) if (!seen.includes(m[0])) seen.push(m[0]);
  return seen;
}

function mustKeep(req: CompleteRequest): string[] {
  const text = req.messages.map((m) => m.content).join("\n");
  const idx = text.lastIndexOf("MUST KEEP (");
  if (idx === -1) return [];
  const section = text.slice(idx);
  const end = section.indexOf("\n\n");
  const re = placeholderRegex();
  const out: string[] = [];
  let m: RegExpExecArray | null;
  const scan = end === -1 ? section : section.slice(0, end);
  while ((m = re.exec(scan))) if (!out.includes(m[0])) out.push(m[0]);
  return out;
}

function skeleton(items: string[]): string {
  return [
    "## Goal",
    "Continue the assigned coding task using the compacted context.",
    "",
    "## Progress",
    `- Reviewed ${items.length} code block(s).`,
    ...items.map((p) => `- ${p} - referenced in the conversation.`),
    "",
    "## Next steps",
    "- Continue from the latest user request.",
  ].join("\n");
}

function fenceOf(body: string, lang: string): string {
  const f = "`".repeat(Math.max(3, longestFenceRun(body) + 1));
  return `${f}${lang}\n${body}\n${f}`;
}

function mangle(body: string): string {
  const lines = body.split("\n");
  lines[0] = (lines[0] ?? "") + " // paraphrased";
  return lines.slice(0, 6).join("\n").replace(/\w+/, (w) => w + "_x");
}

export interface Fake {
  complete: CompleteFn;
  calls: CompleteRequest[];
}

export function makeFake(opts: FakeOptions): Fake {
  const calls: CompleteRequest[] = [];
  const complete: CompleteFn = async (req) => {
    const callNo = calls.length;
    calls.push(req);
    const mode = callNo === 0 ? opts.mode : (opts.retryMode ?? opts.mode);
    const all = promptPlaceholders(req);
    const keep = opts.keep === "required" ? mustKeep(req) : all;
    switch (mode) {
      case "obedient":
        return { text: skeleton(keep) };
      case "paraphrases-code": {
        const extra = all.slice(0, 2).map((p) => {
          const sha8 = /\[\[CODE:([0-9a-f]{8})/.exec(p)?.[1] as string;
          const art = findArtifactBody(opts.artifactRoot, sha8);
          return fenceOf(mangle(art?.body ?? "function paraphrased() { return 1 }"), art?.lang ?? "ts");
        });
        return { text: skeleton(keep) + "\n\n" + extra.join("\n\n") };
      }
      case "emits-fence": {
        const first = all[0];
        const sha8 = first ? (/\[\[CODE:([0-9a-f]{8})/.exec(first)?.[1] as string) : undefined;
        const art = sha8 ? findArtifactBody(opts.artifactRoot, sha8) : undefined;
        return { text: skeleton(keep) + (art ? "\n\n" + fenceOf(art.body, art.lang) : "") };
      }
      case "drops-placeholder":
        return { text: "## Goal\nContinue the task.\n\n## Progress\n- Work happened; details omitted.\n" };
      case "throws":
        throw new Error("forced model failure");
      case "hangs-until-abort":
        return await new Promise<never>((_, reject) => {
          const s = req.signal;
          if (!s) return; // would hang forever; tests always pass a signal
          const fail = () => reject(s.reason ?? Object.assign(new Error("aborted"), { name: "AbortError" }));
          if (s.aborted) fail();
          else s.addEventListener("abort", fail, { once: true });
        });
      case "returns-empty":
        return { text: "" };
      case "unbalanced-fence":
        return { text: skeleton(keep) + "\n\n```ts\nconst leaked = 1;\n" };
      case "alters-placeholder":
        return { text: skeleton(keep.map((p) => p.replace(/lines=\d+/, "lines=9999").replace(/ src=\S+?\]\]/, "]]"))) };
      case "hallucinated-placeholder":
        return { text: skeleton(keep) + "\n- [[CODE:deadbeef lang=ts lines=3 src=-]]" };
      case "malformed-placeholder":
        return { text: skeleton(keep) + "\n- [[CODE:zzzz lang=ts" };
    }
  };
  return { complete, calls };
}
