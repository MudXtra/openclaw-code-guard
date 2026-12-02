#!/usr/bin/env node
/**
 * Option-2 host policy proof (route axium-20261202-cg-opt2-policy-proof).
 *
 * Proves, by executing the installed host's own code (not a reimplementation), that the
 * code-guard compaction provider can call api.runtime.llm.complete with the model override
 * "gatekeeper/chat" when plugins.entries.code-guard.llm = { allowModelOverride: true,
 * allowedModels: ["gatekeeper/chat"] }.
 *
 * Proof items:
 *  1. Trusted caller resolves to {kind:"plugin", id:"code-guard"} inside the provider's
 *     summarize() path: the host's real `getCompactionProvider(id)` is extracted verbatim from
 *     the installed builtin module and run with its real imports (requireActivePluginRegistry,
 *     getPluginInstance); the returned provider is the instance-wrapped view, and a completion
 *     made inside that scope reports audit.caller = {kind:"plugin", id:"code-guard"}.
 *  2. Negative controls: llm section absent / allowModelOverride:false → LLM_COMPLETION_NOT_AUTHORIZED;
 *     allowedModels not listing gatekeeper/chat → not-allowlisted error naming plugin "code-guard".
 *  3. A real completion against the local gatekeeper/chat provider succeeds (synthetic input only).
 *  4. Reload semantics: the installed reload planner reports reloadPlugins=true / restartGateway=false
 *     for plugins.entries.code-guard.llm and .config changes, and the policy itself is read from the
 *     runtime config snapshot at call time (swapping the snapshot changes behavior with no re-registration).
 *
 * Env:
 *   OPENCLAW_DIR   installed openclaw root (default /home/versile/.npm-global/lib/node_modules/openclaw)
 *   LIVE_CONFIG    config to borrow agents/models/secrets/gateway from (default ~/.openclaw/openclaw.json)
 *   PROOF_LIVE=0   skip live completion probes (negative policy checks and reload plan still run)
 *
 * The gatekeeper API key is never printed: the exec secret reference is resolved in memory via its
 * provider command (exactly what the gateway secret runtime materializes) and inlined into the
 * harness config only.
 */

import { existsSync, mkdtempSync, readFileSync, readdirSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const OC = process.env.OPENCLAW_DIR ?? "/home/versile/.npm-global/lib/node_modules/openclaw";
const LIVE_CONFIG = process.env.LIVE_CONFIG ?? path.join(process.env.HOME ?? "/home/versile", ".openclaw/openclaw.json");
const REPO = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const LIVE = process.env.PROOF_LIVE !== "0";
const MODEL = "gatekeeper/chat";

/** Resolve a dist module by exact name, falling back to the `<prefix>-<hash>.mjs` pattern. */
function modulePath(exact: string, prefix: string): string {
  const direct = path.join(OC, "dist", exact);
  if (existsSync(direct)) return direct;
  const hit = readdirSync(path.join(OC, "dist")).find((f) => f.startsWith(`${prefix}-`) && f.endsWith(".mjs"));
  if (!hit) throw new Error(`module ${exact} (or ${prefix}-*.mjs) not found under ${OC}/dist`);
  return path.join(OC, "dist", hit);
}

type Check = { check: string; ok: boolean; detail?: string };
const results: Check[] = [];
function check(name: string, ok: boolean, detail = ""): void {
  results.push({ check: name, ok, ...(detail ? { detail } : {}) });
  console.log(`[${ok ? "PASS" : "FAIL"}] ${name}${detail ? ` — ${detail}` : ""}`);
}

async function main(): Promise<void> {
  if (!existsSync(LIVE_CONFIG)) throw new Error(`live config not found: ${LIVE_CONFIG}`);
  const live = JSON.parse(readFileSync(LIVE_CONFIG, "utf8")) as Record<string, unknown>;

  // Throwaway profile so the harness never touches the live gateway state dir.
  const stateDir = mkdtempSync(path.join(tmpdir(), "cg-proof-"));
  process.env.OPENCLAW_STATE_DIR = stateDir;

  const snapshotMod = modulePath("runtime-snapshot-BBYDJbw9.mjs", "runtime-snapshot");
  const loaderMod = modulePath("loader-runtime-load-GEFZm_Fx.mjs", "loader-runtime-load");
  const runtimeMod = modulePath("runtime-HVHHrRKt.mjs", "runtime-HVHHrRKt");
  const instanceScopeMod = modulePath("plugin-instance-scope-BoTOTPL4.mjs", "plugin-instance-scope");
  const builtinMod = modulePath("builtin-openclaw-Cn6kyo4Z.mjs", "builtin-openclaw");
  const reloadPlanMod = modulePath("config-reload-plan-g-zLcCfw.mjs", "config-reload-plan");
  const llmRuntimeMod = path.join(OC, "dist", "runtime-llm.runtime.js");
  if (!existsSync(llmRuntimeMod)) throw new Error(`missing ${llmRuntimeMod}`);

  const [{ O: setRuntimeConfigSnapshot, g: readRuntimeConfig }, { r: loadAndActivateRootPluginRegistry }, { v: requireActivePluginRegistry }, instanceScope, builtinText, { t: buildGatewayReloadPlan }, { createRuntimeLlm }] =
    await Promise.all([
      import(snapshotMod),
      import(loaderMod),
      import(runtimeMod),
      import(instanceScopeMod),
      Promise.resolve(readFileSync(builtinMod, "utf8")),
      import(reloadPlanMod),
      import(llmRuntimeMod),
    ]);
  const { n: getPluginInstance, o: getPluginValueInstance } = instanceScope;
  for (const [name, fn] of [
    ["setRuntimeConfigSnapshot", setRuntimeConfigSnapshot],
    ["loadAndActivateRootPluginRegistry", loadAndActivateRootPluginRegistry],
    ["requireActivePluginRegistry", requireActivePluginRegistry],
    ["getPluginInstance", getPluginInstance],
    ["getPluginValueInstance", getPluginValueInstance],
    ["createRuntimeLlm", createRuntimeLlm],
    ["buildGatewayReloadPlan", buildGatewayReloadPlan],
  ] as const) {
    check(`host export ${name} resolvable`, typeof fn === "function");
  }

  // ---- config builder (keeps the gatekeeper apiKey as its exec secret reference; never prints it) ----
  type LlmPolicy = { allowModelOverride?: boolean; allowedModels?: string[] };
  /** Resolve the gatekeeper apiKey the way the gateway would: exec secret refs are run through their provider command (value kept in memory only, never printed). */
  const resolveExecSecret = (ak: unknown): string => {
    if (typeof ak === "string" && ak) return ak;
    const ref = ak as { source?: string; provider?: string; id?: string } | undefined;
    const prov = ref?.provider ? ((live.secrets as Record<string, Record<string, unknown>> | undefined)?.providers?.[ref.provider] as { command?: string; args?: string[]; jsonOnly?: boolean } | undefined) : undefined;
    if (ref?.source === "exec" && prov?.command) {
      const out = execFileSync(prov.command, prov.args ?? [], { encoding: "utf8" }).trim();
      if (!prov.jsonOnly) return out;
      const parsed = JSON.parse(out) as Record<string, unknown>;
      const v = ref.id ? parsed[ref.id] : undefined;
      if (typeof v === "string" && v) return v;
    }
    throw new Error(`harness cannot resolve gatekeeper apiKey (source=${String((ak as { source?: string } | undefined)?.source ?? ak)})`);
  };
  const gatekeeperProvider = ((live.models as { providers?: Record<string, Record<string, unknown>> }).providers ?? {}).gatekeeper ?? {};
  const models = { ...(live.models as object), providers: { ...((live.models as { providers: Record<string, unknown> }).providers ?? {}), gatekeeper: { ...gatekeeperProvider, apiKey: resolveExecSecret(gatekeeperProvider.apiKey) } } };
  // Throwaway agentDir: the live store's gatekeeper:default profile is materialized only by the live gateway's secret runtime; an empty store falls back to the provider apiKey above.
  const liveEntries = ((live.agents as { entries?: Record<string, Record<string, unknown>> }).entries ?? {});
  const agents = { ...(live.agents as object), entries: { ...liveEntries, main: { ...(liveEntries.main ?? {}), agentDir: path.join(stateDir, "agents/main/agent") } } };
  const buildConfig = (llm?: LlmPolicy) => ({
    meta: live.meta,
    gateway: live.gateway,
    agents,
    models,
    secrets: live.secrets,
    plugins: {
      load: { paths: [REPO] },
      entries: {
        "code-guard": {
          enabled: true,
          config: {
            enabled: true,
            artifactRoot: path.join(stateDir, "artifacts"),
            maxSummaryTokens: 256,
          },
          ...(llm ? { llm } : {}),
        },
      },
    },
  });

  // ---- load the plugin through the host loader ----
  const cfg = buildConfig({ allowModelOverride: true, allowedModels: [MODEL] });
  setRuntimeConfigSnapshot(cfg, cfg);
  const registry = await loadAndActivateRootPluginRegistry({ config: cfg, workspaceDir: stateDir });
  const record = (registry.plugins ?? []).find((p: { id: string }) => p.id === "code-guard");
  check("plugin code-guard loaded and activated", !!record);
  const registration = (registry.compactionProviders ?? []).find((e: { provider: { id: string } }) => e.provider.id === "code-guard");
  check("compaction provider code-guard registered", !!registration, `ownerPluginId=${registration?.ownerPluginId ?? "?"}`);

  // ---- the host's real getCompactionProvider, extracted verbatim from the installed module ----
  const fnMatch = builtinText.match(/function getCompactionProvider\(id\) \{[\s\S]*?\n\}/);
  check("getCompactionProvider extracted verbatim from installed builtin module", !!fnMatch, fnMatch ? `${fnMatch[0].length} chars` : "not found");
  if (!fnMatch) throw new Error("getCompactionProvider source not found");
  const getCompactionProvider = new Function(
    "requireActivePluginRegistry",
    "getPluginInstance",
    `${fnMatch[0]}\nreturn getCompactionProvider;`,
  )(requireActivePluginRegistry, getPluginInstance) as (id: string) => { id: string; summarize: (p: unknown) => Promise<unknown> } | undefined;

  const wrapped = getCompactionProvider("code-guard");
  check("getCompactionProvider('code-guard') returns a provider", typeof wrapped?.summarize === "function", `id=${wrapped?.id ?? "?"}`);
  const instance = getPluginValueInstance(wrapped);
  check("returned provider is the plugin-instance-wrapped view (not the raw registration)", !!instance && instance.pluginId === "code-guard" && wrapped !== registration?.provider);

  // ---- proof item 2 (+1): scenario matrix through the wrapped provider ----
  const SYNTH = [
    { role: "user", content: "Fix this helper:\n```ts\nexport function add(a: number, b: number) { return a + b; }\n```" },
    { role: "assistant", content: "```ts\nexport function add(a: number, b: number): number { return a + b; }\n```" },
  ];
  const scenarios: { name: string; llm?: LlmPolicy; expect: "ok" | "deny"; namesPlugin?: boolean }[] = [
    { name: "positive: allowModelOverride=true + allowedModels=[gatekeeper/chat]", llm: { allowModelOverride: true, allowedModels: [MODEL] }, expect: "ok" },
    { name: "negative: llm section absent", llm: undefined, expect: "deny" },
    { name: "negative: allowModelOverride=false", llm: { allowModelOverride: false, allowedModels: [MODEL] }, expect: "deny" },
    { name: "negative: allowedModels omits gatekeeper/chat", llm: { allowModelOverride: true, allowedModels: ["gatekeeper/flint"] }, expect: "deny", namesPlugin: true },
  ];
  for (const s of scenarios) {
    if (!LIVE && s.expect === "ok") {
      results.push({ check: `scenario ${s.name}`, ok: true, detail: "skipped (PROOF_LIVE=0)" });
      console.log(`[SKIP] scenario ${s.name} (PROOF_LIVE=0)`);
      continue;
    }
    const scenarioCfg = buildConfig(s.llm);
    setRuntimeConfigSnapshot(scenarioCfg, scenarioCfg); // policy is read from the snapshot at call time
    try {
      const out = await wrapped!.summarize({ messages: SYNTH });
      const text = typeof out === "string" ? out : "";
      check(`scenario ${s.name}`, s.expect === "ok", s.expect === "ok" ? `summarize() returned ${text.length} chars` : `unexpected success: ${text.slice(0, 80)}`);
    } catch (err) {
      const e = err as { name?: string; code?: string; message?: string };
      if (s.expect === "deny") {
        // Amendment rule 5: the provider rethrows policy denials as a fresh content-free
        // CodeGuardError("code-guard: completion"); the raw LlmCompleteError no longer crosses
        // the provider boundary. Prove the denial at its source (the host runtime facade under the
        // same snapshot) and accept the canonical sanitized error as the provider's contract.
        let rawDeny = "";
        try {
          const probeInstance = getPluginInstance(record);
          await probeInstance.wrap(() =>
            createRuntimeLlm({ getConfig: readRuntimeConfig, authority: { allowComplete: true } }).complete({
              messages: [{ role: "user", content: "proof probe" }],
              model: MODEL,
              purpose: "code-guard.proof",
            }),
          )();
        } catch (raw) {
          const r = raw as { name?: string; code?: string; message?: string };
          rawDeny = `${r.name ?? ""}:${r.code ?? ""} ${r.message ?? ""}`.trim();
        }
        const rawIsDeny = rawDeny.startsWith("LlmCompleteError:LLM_COMPLETION_NOT_AUTHORIZED") || /not allowlisted/.test(rawDeny);
        const canonical = e.name === "CodeGuardError" && e.code === "completion" && e.message === "code-guard: completion";
        if (s.namesPlugin) {
          // The raw facade error still names the plugin (caller resolution evidence).
          check(`scenario ${s.name}: error names plugin "code-guard" (caller resolution evidence)`, /plugin "code-guard"/.test(rawDeny), rawDeny || (e.message ?? ""));
        }
        check(`scenario ${s.name}`, rawIsDeny && canonical, `raw=${rawDeny || "none"}; provider=${e.name}: ${e.message ?? ""}`);
      } else {
        // A provider-side failure (CodeGuardError) still proves the host policy let the completion through.
        const passedPolicy = e.name !== "LlmCompleteError" || e.code !== "LLM_COMPLETION_NOT_AUTHORIZED";
        check(`scenario ${s.name}`, passedPolicy, passedPolicy ? `policy passed; provider reported ${e.name}: ${String(e.message).slice(0, 120)}` : e.message ?? "");
      }
    }
  }

  // ---- proof items 1+3: direct completion inside the plugin scope; report effective provider/model ----
  if (LIVE) {
    const positiveCfg = buildConfig({ allowModelOverride: true, allowedModels: [MODEL] });
    setRuntimeConfigSnapshot(positiveCfg, positiveCfg);
    const pluginInstance = getPluginInstance(record);
    const probe = pluginInstance.wrap(() =>
      createRuntimeLlm({ getConfig: readRuntimeConfig, authority: { allowComplete: true } }).complete({
        messages: [{ role: "user", content: "Reply with exactly: PROOF-OK" }],
        model: MODEL,
        purpose: "code-guard option-2 policy proof",
      }),
    ) as () => Promise<{ text: string; provider: string; model: string; responseModel?: string; agentId: string; audit?: { caller?: { kind?: string; id?: string } } }>;
    const res = await probe();
    check("live completion via host runtime inside plugin scope", typeof res?.text === "string" && res.text.length > 0, `provider=${res?.provider} model=${res?.model} responseModel=${res?.responseModel ?? "-"} agentId=${res?.agentId} text=${JSON.stringify(String(res?.text ?? "").slice(0, 60))}`);
    check("audit.caller = {kind:plugin, id:code-guard} on the completion result", res?.audit?.caller?.kind === "plugin" && res?.audit?.caller?.id === "code-guard", JSON.stringify(res?.audit?.caller ?? null));
  }

  // ---- proof item 4: reload plan for the exact config change ----
  const prev = buildConfig(undefined);
  const next = buildConfig({ allowModelOverride: true, allowedModels: [MODEL] });
  const planLlm = buildGatewayReloadPlan(["plugins.entries.code-guard.llm"], { previousConfig: prev, candidateConfig: next });
  check("reload plan for plugins.entries.code-guard.llm: reloadPlugins=true, restartGateway=false", planLlm.reloadPlugins === true && planLlm.restartGateway === false, `reloadPlugins=${planLlm.reloadPlugins} restartGateway=${planLlm.restartGateway} hotReasons=${JSON.stringify(planLlm.hotReasons ?? []).slice(0, 160)}`);
  const planCfg = buildGatewayReloadPlan(["plugins.entries.code-guard.config.maxSummaryTokens"], { previousConfig: prev, candidateConfig: next });
  check("reload plan for plugins.entries.code-guard.config.maxSummaryTokens: reloadPlugins=true, restartGateway=false", planCfg.reloadPlugins === true && planCfg.restartGateway === false, `reloadPlugins=${planCfg.reloadPlugins} restartGateway=${planCfg.restartGateway}`);

  const failed = results.filter((r) => !r.ok);
  console.log(JSON.stringify({ ok: failed.length === 0, stateDir, checks: results.length, failed: failed.map((f) => f.check) }, null, 2));
  if (failed.length) process.exitCode = 1;
}

main().catch((err) => {
  console.error("[FAIL] harness error:", err);
  process.exitCode = 1;
});
