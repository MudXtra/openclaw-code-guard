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
  /** Explicit model ref; the option-2 build always sends GUARD_MODEL ("gatekeeper/chat"). */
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

/** Option-2 config surface: exactly `enabled`, `artifactRoot`, `maxSummaryTokens` (see docs/code-guard-host-contract-design.md). */
export interface GuardConfig {
  enabled: boolean;
  /** Single shared root for `code-guard-<32hex>.json` bulk files (~ expanded, resolved to absolute). */
  artifactRoot: string;
  maxSummaryTokens: number;
}

export const DEFAULT_CONFIG: GuardConfig = {
  enabled: true,
  artifactRoot: "~/.openclaw/plugins/code-guard-compaction/agents/_shared",
  maxSummaryTokens: 4096,
};

/**
 * Every non-abort failure the provider can observe, named by stage
 * (docs/code-guard-host-contract-design.md, "Cross-review amendment" rule 5).
 * The thrown error carries nothing but this category: no cause, stack, path or content.
 */
export const FAILURE_CATEGORIES = [
  "disabled",
  "extraction",
  "storage",
  "references",
  "prompt",
  "input-too-large",
  "completion",
  "output",
  "internal",
] as const;
export type FailureCategory = (typeof FAILURE_CATEGORIES)[number];

export class CodeGuardError extends Error {
  readonly code: string;
  constructor(message: string, code: string) {
    super(message);
    this.name = "CodeGuardError";
    this.code = code;
  }
}

/** The one canonical error shape for a provider failure: message === `code-guard: <category>`. */
export function codeGuardError(category: FailureCategory): CodeGuardError {
  return new CodeGuardError(`code-guard: ${category}`, category);
}
