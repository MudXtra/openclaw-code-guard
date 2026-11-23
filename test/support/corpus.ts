import { readdirSync, readFileSync, existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export interface CorpusItem {
  id: string;
  kind: "synthetic" | "real";
  description?: string;
  previousSummary?: string;
  messages: unknown[];
}

const here = path.dirname(fileURLToPath(import.meta.url));
export const REPO = path.resolve(here, "../..");

function load(dir: string, kind: CorpusItem["kind"]): CorpusItem[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith(".json"))
    .sort()
    .map((f) => {
      const j = JSON.parse(readFileSync(path.join(dir, f), "utf8")) as Omit<CorpusItem, "kind">;
      return { ...j, kind, id: j.id ?? f.replace(/\.json$/, "") };
    });
}

export const loadSynthetic = (): CorpusItem[] => load(path.join(REPO, "corpus/synthetic"), "synthetic");
export const loadReal = (): CorpusItem[] => load(path.join(REPO, "corpus/real"), "real");
export const loadAll = (): CorpusItem[] => [...loadSynthetic(), ...loadReal()];
