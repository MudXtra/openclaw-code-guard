# code-guard — OpenClaw compaction provider (Stage 2)

Extracts fenced code from the transcript into sha256-addressed artifacts, has the model summarize with `[[CODE:…]]` placeholders, validates the result (balanced fences, placeholders present, no unmatched fences), and re-inlines small active blocks verbatim. Any failure (other than a caller abort, which is re-thrown) makes OpenClaw fall back to built-in summarization.

Status: built and tested OFFLINE only (route codebringer:02203). NOT installed, NOT enabled on the live Gateway; live enable needs Ray's separate approval.

- Tests: `npm test` (376), `npm run typecheck`, `npm run report` -> REPORT.md / report.json. Real-transcript corpus is scrubbed copies in gitignored `corpus/real/` (`npm run corpus:real`); synthetic adversarial corpus in `corpus/synthetic/`.
- Config (plugin config, see openclaw.plugin.json): `enabled`, `artifactRoot`, `maxInlineLines` (40), `maxSummaryChars` (7500), `activeMessages`, `maxActiveBlocks`, `maxSummaryTokens`, `sessionBucket`.
- NOT executed install notes: build (`npm run build`), install the package as an OpenClaw plugin, then set `agents.defaults.compaction.provider` to this plugin's provider id (forces `mode: "safeguard"`). Undo: unset `provider`.
- Known limits: the host post-processes provider output (budget fitting/suffix) and that step is not simulated; token-cost figures are char/4 estimates; no live model was used.
