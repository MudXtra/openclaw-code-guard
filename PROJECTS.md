# Project boundaries

## First-use project map workflow
PROJECTS.md is a maintained map of verified facts, not a task list or source of new permission. Never record secrets, real connection strings, or sensitive data.

## Files and paths
- Repository root is the plugin package: `package.json`, `package-lock.json`, and `openclaw.plugin.json`
- Plugin id `code-guard`, category `context`, activation `onStartup`. It is a compaction provider, not a tools-only plugin.
- Runtime entry is `./dist/index.js` (`package.json` `main` and `openclaw.extensions`). Source is `src/`.
- Tests live in `test/**/*.test.ts` and use `node:test` plus `node:assert/strict`. There is no separate test package.
- `scripts/` holds `gc.ts`, `extract-real.ts`, and `report.ts`. `corpus/` and `docs/` are repository data and notes.
- Interactive UI: N/A. Application database: N/A.
- Protected paths: N/A. Do not edit `corpus/` or generated report output unless the task asks for it.
- Toolchain recorded from the repo, not from a fresh install: `engines.node` is `>=24`. This map was written on Node.js v26.12.1 with npm 11.20.0. Package manager is npm (lockfile is `package-lock.json`). Peer dependency `openclaw` is `>=2026.11.3` and optional. `openclaw.plugin.json` does not pin a tighter host version than `package.json` `openclaw.compat.pluginApi` `>=2026.11.3` and `minGatewayVersion` `2026.11.3`.

## Verification prerequisites and evidence
Run commands from the repository root. Before running a command, verify the package's scripts. There is no lint script and no Prettier script; do not invent them.

In the final report, name every command actually run and its outcome. Name relevant checks not run and why.

## Targeted commands

| Check | Command |
| --- | --- |
| Package tests | `npm test` |
| One test file | `node --test --test-reporter=spec test/<file>.test.ts` |
| Type checking | `npm run typecheck` |
| Build | `npm run build` |
| Garbage-collect local artifacts | `npm run gc` |
| Report | `npm run report` |

`npm test` runs `node --test --test-reporter=spec "test/**/*.test.ts"`. Do not pass Vitest flags.

This map does not record an isolated OpenClaw install test. Do not claim one from a package listing alone.
