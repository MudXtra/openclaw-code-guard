import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { resolveOpenclawDir } from "../../scripts/openclaw-dir.ts";

export const OC = resolveOpenclawDir();

export function distSource(needle: string): string | undefined {
  const dist = path.join(OC, "dist");
  if (!existsSync(dist)) return undefined;
  for (const f of readdirSync(dist)) {
    if (!f.endsWith(".mjs")) continue;
    const t = readFileSync(path.join(dist, f), "utf8");
    if (t.includes(needle)) return t;
  }
  return undefined;
}

export interface ContractCheck {
  name: string;
  ok: boolean | "skipped";
  detail: string;
}

/** Static checks of the host call/registration contract against the installed openclaw dist. */
export function checkHostContract(): ContractCheck[] {
  const out: ContractCheck[] = [];
  const call = distSource("compactionProvider.summarize({");
  if (!call) {
    return [{ name: "host call shape", ok: "skipped", detail: `openclaw dist not found under ${OC}` }];
  }
  const i = call.indexOf("compactionProvider.summarize({");
  const snippet = call.slice(i, i + 1800);
  const keys = ["messages:", "signal,", "customInstructions:", "summarizationInstructions,", "previousSummary"];
  out.push({ name: "host passes {messages, signal, customInstructions, summarizationInstructions, previousSummary}", ok: keys.every((k) => snippet.includes(k)), detail: keys.join(" ") });
  out.push({ name: "host treats non-string/blank result as failure (falls back)", ok: /typeof providerResult === "string" && providerResult\.trim\(\)/.test(snippet) && /returned empty result, falling back to LLM/.test(snippet), detail: "typeof providerResult === 'string' && providerResult.trim()" });
  out.push({ name: "host re-throws when signal.aborted, otherwise falls back", ok: /if \(signal\?\.aborted\) throw err;/.test(snippet) && /failed, falling back to LLM/.test(snippet), detail: "if (signal?.aborted) throw err;" });
  const reg = distSource("const registerCompactionProvider = (record, provider) =>");
  if (reg) {
    const j = reg.indexOf("const registerCompactionProvider = (record, provider) =>");
    const s = reg.slice(j, j + 900);
    out.push({ name: "registry requires non-empty id and a summarize function; rejects duplicate ids", ok: /provider\?\.id/.test(s) && /typeof provider\?\.summarize !== "function"/.test(s) && /already registered/.test(s), detail: "registerCompactionProvider" });
  } else out.push({ name: "registry requirements", ok: "skipped", detail: "registry module not found" });
  const docs = path.join(OC, "docs/plugins/manifest/capabilities.md");
  out.push({
    name: "manifest has no contracts.compactionProviders key (none declared)",
    ok: existsSync(docs) ? !readFileSync(docs, "utf8").includes("compactionProviders") : "skipped",
    detail: "docs/plugins/manifest/capabilities.md",
  });
  return out;
}
