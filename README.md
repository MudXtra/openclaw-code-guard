> Historical baseline, not the build contract for the pending option-2 change. See [the current design](docs/code-guard-host-contract-design.md); this file describes the old implementation until Forge updates it.

# code-guard — OpenClaw compaction provider (Stage 2)

Extracts fenced code from the transcript into sha256-addressed artifacts, has the model summarize with `[[CODE:…]]` placeholders, validates the result (balanced fences, placeholders present, no unmatched fences), and re-inlines small active blocks verbatim. Any failure (other than a caller abort, which is re-thrown) makes OpenClaw fall back to built-in summarization.

Status: built and tested OFFLINE only (route codebringer:02203). NOT installed, NOT enabled on the live Gateway; live enable needs Ray's separate approval.

- Tests: `npm test` (376), `npm run typecheck`, `npm run report` -> REPORT.md / report.json. Real-transcript corpus is scrubbed copies in gitignored `corpus/real/` (`npm run corpus:real`); synthetic adversarial corpus in `corpus/synthetic/`.
- Per-agent roots: set `agents: [..]` and the plugin registers one provider `code-guard-<agent>` per agent, artifacts under `<artifactBase>/<agent>` (default `~/.openclaw/plugins/code-guard-compaction/agents/<agent>`). Enable per agent with `agents.entries.<id>.compaction.provider = "code-guard-<id>"`; do not use `agents.defaults`. The host never tells a provider which agent it serves, so the provider id is the only per-agent channel.
- `mode: "extractive"` makes the whole summary model-free: user requests kept, old tool output masked to size/first line/error lines, assistant prose reduced by TextRank-lite plus identifier/decision bonuses, active code kept by the same placeholder/rehydrate path. Deterministic; any validation failure falls back to the host summarizer (a model). It is lossier than a model summary on reasoning prose.
- Retention: `npm run gc -- [--agent NAME] [--max-age-days 30] [--max-mb 100] [--grace-hours 24] [--apply]` (dry-run by default). Artifact reuse refreshes mtime, so age means "unused for N days".
- Config (plugin config, see openclaw.plugin.json): `enabled`, `artifactRoot`, `maxInlineLines` (40), `maxSummaryChars` (7500), `activeMessages`, `maxActiveBlocks`, `maxSummaryTokens`, `sessionBucket`.
- NOT executed install notes: build (`npm run build`), install the package as an OpenClaw plugin, then set `agents.defaults.compaction.provider` to this plugin's provider id (forces `mode: "safeguard"`). Undo: unset `provider`.
- Known limits: the host post-processes provider output (budget fitting/suffix) and that step is not simulated; token-cost figures are char/4 estimates; no live model was used.
