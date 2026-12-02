import type { CompleteFn, CompleteRequest } from "../../src/types.ts";

export type FakeMode = "obedient" | "throws" | "returns-empty" | "returns-fenced" | "hangs-until-abort" | "custom";

export interface FakeOptions {
  mode: FakeMode;
  /** Model text for mode "custom". */
  text?: string;
}

export interface Fake {
  complete: CompleteFn;
  calls: CompleteRequest[];
}

const OBEDENT_TEXT = [
  "## Goal",
  "Continue the assigned coding task using the compacted context.",
  "",
  "## Progress",
  "- Reviewed the marked code blocks; work proceeded as planned.",
  "",
  "## Key facts",
  "- Code bodies live in the bulk file; the summary references blocks by marker.",
  "",
  "## Next steps",
  "- Continue from the latest user request.",
].join("\n");

export function makeFake(opts: FakeOptions): Fake {
  const calls: CompleteRequest[] = [];
  const complete: CompleteFn = async (req) => {
    calls.push(req);
    switch (opts.mode) {
      case "obedient":
        return { text: OBEDENT_TEXT };
      case "custom":
        return { text: opts.text ?? "" };
      case "throws":
        throw new Error("forced model failure");
      case "returns-empty":
        return { text: "" };
      case "returns-fenced":
        return { text: "## Goal\nHere is the code:\n```ts\nconst leaked = 1;\n```\n" };
      case "hangs-until-abort":
        return await new Promise<never>((_, reject) => {
          const s = req.signal;
          if (!s) return; // would hang forever; tests always pass a signal
          const fail = () => reject(s.reason ?? Object.assign(new Error("aborted"), { name: "AbortError" }));
          if (s.aborted) fail();
          else s.addEventListener("abort", fail, { once: true });
        });
    }
  };
  return { complete, calls };
}
