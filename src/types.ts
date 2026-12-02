/** Minimal structural types; the host passes `unknown[]` so everything is narrowed defensively. */

export interface TextBlock {
  type: "text";
  text: string;
  [k: string]: unknown;
}
export interface ToolCallBlock {
  type: "toolCall";
  id?: string;
  name?: string;
  arguments?: unknown;
  [k: string]: unknown;
}
export type Block = { type: string; [k: string]: unknown };

export interface AgentMessage {
  role: string;
  content?: string | Block[];
  toolCallId?: string;
  toolName?: string;
  [k: string]: unknown;
}

export interface CompleteRequest {
  messages: { role: "system" | "user" | "assistant"; content: string }[];
  /** Explicit model ref (e.g. "gatekeeper/chat"); host policy must grant allowModelOverride + allowlist. */
  model?: string;
  systemPrompt?: string;
  purpose?: string;
  maxTokens?: number;
  temperature?: number;
  signal?: AbortSignal;
}
export interface CompleteResult {
  text: string;
  [k: string]: unknown;
}
/** Model-injected completion function (api.runtime.llm.complete in production). */
export type CompleteFn = (req: CompleteRequest) => Promise<CompleteResult>;

export interface Logger {
  debug?: (m: string) => void;
  info: (m: string) => void;
  warn: (m: string) => void;
  error: (m: string) => void;
}

export interface SummarizeParams {
  messages: unknown[];
  signal?: AbortSignal;
  compressionRatio?: number;
  customInstructions?: string;
  summarizationInstructions?: { identifierPolicy?: "strict" | "off" | "custom"; identifierInstructions?: string };
  previousSummary?: string;
}

export interface GuardConfig {
  enabled: boolean;
  /** "model": summarise with the host LLM; "extractive": deterministic, no model call for the prose either. */
  mode: "model" | "extractive";
  /** Root used when `agents` is empty (single shared provider `code-guard`). */
  artifactRoot: string;
  /** Per-agent providers `code-guard-<agent>`, each with root `<artifactBase>/<agent>`. */
  agents: string[];
  artifactBase: string;
  /** Automatic retention on each compaction. Unused for this many days -> delete. 0 = off. */
  retentionDays: number;
  /** If the root is over maxRootMb, artifacts unused for this many days are also deleted (oldest first) until under it. */
  pressureDays: number;
  maxRootMb: number;
  maxInlineLines: number;
  /**
   * Soft cap on the final summary length. The host truncates the tail of provider output beyond 16,000 chars
   * (and may give the body as little as half of that), which could cut an inlined fence in half; when the
   * rehydrated text exceeds this, the largest inlined blocks are demoted to pointers. 0 disables the cap.
   */
  maxSummaryChars: number;
  /** Optional fixed bucket name; otherwise derived (see bucket.ts). */
  sessionBucket?: string;
  /**
   * Explicit model ref passed to api.runtime.llm.complete (option 2). Empty/omitted means no override:
   * the host resolves the target agent's configured model. When set, the host requires
   * plugins.entries.code-guard.llm.allowModelOverride=true and the ref in llm.allowedModels.
   */
  llmModel?: string;
  /** Messages at the tail considered "recent" for activeness. */
  activeMessages: number;
  /** Hard cap on blocks that must survive (most recent win). */
  maxActiveBlocks: number;
  maxSummaryTokens: number;
  /** Per-message char cap in the prompt (head+tail kept; placeholders never cut). */
  maxMessageChars: number;
  /** Total char cap of the transcript section of the prompt. */
  maxInputChars: number;
}

export const DEFAULT_CONFIG: GuardConfig = {
  enabled: true,
  mode: "model",
  artifactRoot: "~/.openclaw/plugins/code-guard-compaction/agents/_shared",
  agents: [],
  artifactBase: "~/.openclaw/plugins/code-guard-compaction/agents",
  retentionDays: 30,
  pressureDays: 7,
  maxRootMb: 100,
  maxInlineLines: 40,
  maxSummaryChars: 7500,
  activeMessages: 6,
  maxActiveBlocks: 12,
  maxSummaryTokens: 4096,
  maxMessageChars: 8000,
  maxInputChars: 240_000,
};

export class CodeGuardError extends Error {
  readonly code: string;
  constructor(message: string, code: string) {
    super(message);
    this.name = "CodeGuardError";
    this.code = code;
  }
}
