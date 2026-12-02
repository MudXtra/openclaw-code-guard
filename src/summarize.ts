import type { Extraction } from "./extract.ts";
import type { GuardConfig, SummarizeParams } from "./types.ts";

/** Fixed model for the single reduced-messages completion (host policy must allow the override). */
export const GUARD_MODEL = "gatekeeper/chat";

/**
 * Rule 4: conservative UTF-8 byte cap on the exact system + user prompt (512 KiB). Over the cap the
 * compaction fails once with `input-too-large` and no model call; there is no chunking. This is a
 * byte bound, not a tokenizer guarantee - a provider may still reject an in-cap prompt, which then
 * falls back safely.
 */
export const MAX_PROMPT_BYTES = 524_288;

export const SYSTEM_PROMPT = `You are the compaction summarizer for a coding agent. Write a dense, factual summary of the conversation so the agent can continue the work without the original messages.
CODE-GUARD RULES:
- All fenced code from this conversation has been moved into one bulk file: {bulkPath}. In the transcript below, every extracted code block is replaced by [[CODE-GUARD-BLOCK:<n>]]; block n is the n-th entry of that file.
- Never reproduce code fences or code bodies in your answer. Refer to code only by its [[CODE-GUARD-BLOCK:<n>]] marker.
- Do not invent code contents; the bulk file is the only source of truth for code.
- Cover: goal, progress so far, key decisions/facts, and next steps.`;

export interface PromptBuild {
  system: string;
  user: string;
}

export function buildPrompt(ex: Extraction, params: SummarizeParams, _config: GuardConfig, bulkPath: string): PromptBuild {
  const system = SYSTEM_PROMPT.replaceAll("{bulkPath}", bulkPath);
  const sections: string[] = [];
  if (ex.reducedPreviousSummary !== undefined && ex.reducedPreviousSummary !== "") {
    sections.push(`PREVIOUS SUMMARY (earlier code lives in earlier bulk files; markers below refer to the NEW bulk file):\n${ex.reducedPreviousSummary}`);
  }
  const transcript = ex.reducedMessages
    .map((m, i) => `[#${i} ${m.role}] ${JSON.stringify(m.content ?? "")}`)
    .join("\n");
  sections.push(`TRANSCRIPT (reduced):\n${transcript}`);
  if (params.customInstructions) sections.push(`CUSTOM INSTRUCTIONS:\n${params.customInstructions}`);
  const identifierInstructions = params.summarizationInstructions?.identifierInstructions;
  if (identifierInstructions) sections.push(`IDENTIFIER INSTRUCTIONS:\n${identifierInstructions}`);
  return { system, user: `New bulk file: ${bulkPath}\n\n${sections.join("\n\n")}` };
}
