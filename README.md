# code-guard — OpenClaw compaction provider

code-guard is an OpenClaw compaction provider. When a session is compacted, code-guard moves the
session's code into a bulk file and has a configured model summarize everything else. The summary
always points back at the file, so compaction cannot silently rewrite or corrupt code. If anything
fails, OpenClaw writes its normal summary instead and nothing is lost.

## 1. What it does

- One bulk file per compaction, holding every fenced code block and every tool-call argument
  string of 256 bytes or more (JSON with base64 bodies; see section 6).
- The summary starts with `Code guard file: <path>` (the file just written), then up to 20
  `Previous code guard reference:` lines (older bulk files that still exist), then a blank line,
  then the model's summary.
- On any failure the host writes its normal summary. The provider's own error carries only a
  category (`code-guard: <category>`), never conversation content.

## 2. Limits, stated plainly

- Not extracted: tool-call strings under 256 bytes, unfenced code, fences that open mid-line.
- Host-added "preserved turns" and split-turn sections still copy raw code into the summary.
- The guard is bypassed on fallback, on inputs over 524,288 bytes, and on native or server-side
  compaction.
- References older than 7 days or beyond the newest 20 drop out of the summary.
- A reference found unavailable is not re-emitted in new output; the exact old unavailable line
  is accepted on input and rechecked once more, so a restored file can come back one round
  before the reference is gone for good.
- A failed compaction can leave an unreferenced bulk file for up to 7 days (until the sweep
  removes it).
- Under a very small host summary budget the first line can be cut, and the file name and
  earlier references are lost.
- The host's readers tolerate `toolUse`, `functionCall` and `tool_use` blocks; these pass
  unextracted.

## 3. Requirements

- OpenClaw 2026.11.3 or later.
- Node 24 or later.
- A configured model with the id the plugin calls. The id is fixed in code: `GUARD_MODEL` in
  `src/summarize.ts`, currently `gatekeeper/chat`. To change it, edit that constant and rebuild
  (`npm run build`); the build must be redone whenever it changes.

## 4. Install

1. Build: `npm run build`
2. Install as an OpenClaw plugin: `openclaw plugins install --force --accept-capabilities <path-to-checkout>`
   (`--force` confirms a non-ClawHub source; `--accept-capabilities` grants the plugin's declared
   capabilities. For a dev checkout whose `node_modules` is a symlink, install from a copy of the
   checkout without `node_modules` — the code safety scan enforces a dependency boundary.)
3. Set the configuration in section 5 (plugin entry, `llm` policy, provider setting).
4. First install: reload plugins (`openclaw plugins reload code-guard`) or restart the gateway. Upgrade: restart the gateway (see below).

Upgrading a running gateway from an older code-guard build needs a gateway restart.
`openclaw plugins reload code-guard` is not enough on OpenClaw 2026.11.3: the running gateway
keeps the old build's default config values (`mode`, `agents`, `artifactBase`, ...) even after
they are removed from `openclaw.json`, so the new build's schema refuses the reload
("schema is false"). The previous build keeps serving, so nothing breaks, but the upgrade does
not happen until the restart. Order:

1. Remove the keys this build dropped from `plugins.entries.code-guard.config` (section 5). The old build accepts the trimmed config.
2. Install the new build (step 2 above).
3. Restart the gateway. Do not reload.

The new build rejects configs that still contain removed keys (section 5), so installing it over
an unmigrated config fails registration with a config error until the keys are removed.

## 5. Configuration

- `plugins.entries.code-guard.enabled` — boolean, default `true`. Enables the plugin itself.
- `plugins.entries.code-guard.config.enabled` — boolean, default `true`. The plugin's own switch;
  when `false`, compactions through the provider fail with `code-guard: disabled` and the host
  writes its normal summary.
- `plugins.entries.code-guard.config.artifactRoot` — string, default
  `~/.openclaw/plugins/code-guard-compaction/agents/_shared`. The single shared root for bulk
  files. `~` and `~/...` are expanded; relative paths, `/`, the user's home directory, and any
  ancestor of `~/.openclaw` are refused with a config error (no provider is registered and no
  sweep is scheduled).
- `plugins.entries.code-guard.config.maxSummaryTokens` — integer, 256–32768, default `4096`.
  Token cap requested from the guard model.
- `plugins.entries.code-guard.llm.allowModelOverride` — boolean, required: `true`. The plugin
  always names its model explicitly; without this the host denies the call.
- `plugins.entries.code-guard.llm.allowedModels` — string array, required: the model id, i.e.
  `["gatekeeper/chat"]`. The only model the plugin may call.
- `plugins.entries.code-guard.llm.allowedCompletionModels` — string array, optional lock. When
  set, the plugin can call no other model for completions; add it (with the same id,
  `["gatekeeper/chat"]`) when you want completions locked to exactly that model. Omitting it
  leaves `allowedModels` as the only model restriction.
- `agents.defaults.compaction.provider` — string. Set to `code-guard` to route compaction here.

Old configs containing keys this build removed (`mode`, `agents`, `artifactBase`, `retentionDays`,
`pressureDays`, `maxRootMb`, `maxInlineLines`, `maxSummaryChars`, `sessionBucket`,
`activeMessages`, `maxActiveBlocks`, `llmModel`) fail with a config error that lists them; remove
those keys first, then install the new build and restart the gateway (section 4). A plugin reload
is refused even after the keys are removed.

Complete example (`openclaw.json` fragment):

```json5
{
  "plugins": {
    "entries": {
      "code-guard": {
        "enabled": true,
        "config": {
          "enabled": true,
          "artifactRoot": "~/.openclaw/plugins/code-guard-compaction/agents/_shared",
          "maxSummaryTokens": 4096
        },
        "llm": {
          "allowModelOverride": true,
          "allowedModels": ["gatekeeper/chat"]
        }
      }
    }
  },
  "agents": {
    "defaults": {
      "compaction": {
        "provider": "code-guard"
      }
    }
  }
}
```

## 6. Where files go

- Root: `plugins.entries.code-guard.config.artifactRoot` (default
  `~/.openclaw/plugins/code-guard-compaction/agents/_shared`).
- Each compaction writes one new file directly under the root, `code-guard-<32hex>.json`, mode
  0600, created exclusively — it never overwrites an existing file.
- Contents: JSON — `{"version":1,"blocks":[{"info","bodyBase64","sha256"}, ...]}`. Bodies are
  base64 of the exact UTF-8 bytes; `info` is the exact fence info string, or
  `toolCall:<name>.<path>` for a tool-call argument.
- Older builds also left legacy files named `s-<16 hex>/<64hex>.<ext>`. That exact bucket shape
  is the only one recognized today; folders with any other name under the root are never entered.

## 7. Cleanup

- Service `code-guard-retention`: runs at startup and hourly.
- Removes recognized regular files strictly older than 7 days by modification time: bulk files
  directly under the root and legacy files inside `s-<16 hex>` buckets.
- Recognized names only; never follows symlinks inside the root or as the root itself; a root
  reached through a symlinked parent is checked by its real path; never deletes folders. Unknown
  names and symlinks are left alone and counted.
- Manual run: `npm run gc` (dry run — lists what would be removed) and `npm run gc -- --apply`.
  With no `--root` it sweeps the default root and the per-agent roots under
  `~/.openclaw/plugins/code-guard-compaction/agents/`, not a custom `artifactRoot`; pass
  `--root <dir>` to sweep one root.

## 8. Reading a stored file

- The agent takes the path from the summary's first line (`Code guard file: <path>`) and decodes
  the `bodyBase64` of the block it needs. `[[CODE-GUARD-BLOCK:<n>]]` markers in the summary text
  point at block positions in that file.
- When a referenced file is gone, older summaries show the exact line
  `Unavailable code guard reference: <path> (request source)`. Current builds recheck such a
  reference and, while it is gone, omit it from new output instead of repeating the line.
- When the file is gone, the agent must ask for the source again rather than reconstruct the
  code from the summary.

## 9. Where summaries are made

- The plugin sends the reduced conversation — user text, tool results, unfenced code and short
  tool-call strings, with fenced code and long arguments replaced by markers and thinking blocks
  not sent — to the configured model in one call.
- Privacy note: if that model's endpoint is plain HTTP on a local network, this text — including
  any secrets in tool output — crosses the network unencrypted. Use HTTPS or an on-host endpoint
  if that matters.
- If the call fails, the host summarizes with the agent's normal model (fallback).

## 10. Same-user limit

All agents on a host run as one OS user and share one artifact folder. The folder is not access
isolation between agents: anything running as that user can read or replace the files the plugin
writes. The sweep's check-then-delete race is accepted under the same limit.

## 11. Uninstall and rollback

- Roll back to a previous build: restore the previous config if the current one uses keys the
  older build does not know, reinstall the previous plugin package (or checkout), then restart the
  gateway. A plugin reload is not reliable across builds whose config schemas differ.
- Remove the provider setting: delete `agents.defaults.compaction.provider`; the host returns to
  built-in summarization.
- Remove the plugin entry: delete `plugins.entries.code-guard`.
- Uninstall the package: `openclaw plugins uninstall code-guard --force` (the plugin id; `--force`
  skips the confirmation prompt outside an interactive terminal).
- Left on disk: bulk files under the artifact root are not deleted by uninstalling. Without the
  plugin's service running, remove them manually or reinstall to let the sweep age them out.

## 12. Development

- `npm test` — full suite (node:test over the synthetic corpus and unit tests).
- `npm run typecheck` — `tsc --noEmit`.
- `npm run build` — emits `dist/`.
- Dist hash: `find dist -type f | sort | xargs sha256sum | sha256sum`
