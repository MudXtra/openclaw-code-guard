import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { describe, it } from "node:test";
import { REPO } from "./support/corpus.ts";

/**
 * Opt-in host policy proof (option 2 model passthrough).
 * Run with OPENCLAW_HOST_PROOF=1 to execute scripts/host-policy-proof.ts against the installed
 * openclaw host (live gatekeeper completion unless PROOF_LIVE=0). Normal `npm test` skips it.
 */
const RUN = process.env["OPENCLAW_HOST_PROOF"] === "1";

describe("host policy proof (option 2: llmModel passthrough vs host allowModelOverride policy)", () => {
  it("scripts/host-policy-proof.ts passes against the installed host", { skip: RUN ? false : "set OPENCLAW_HOST_PROOF=1 to run the in-process host proof" }, () => {
    const out = execFileSync("node", [path.join("scripts", "host-policy-proof.ts")], {
      cwd: REPO,
      encoding: "utf8",
      timeout: 300_000,
      env: { ...process.env, OPENCLAW_HOST_PROOF: "1" },
    });
    assert.ok(!out.includes("[FAIL]"), `harness reported failures:\n${out}`);
    const json = JSON.parse(out.slice(out.indexOf("{\n  \"ok\"")));
    assert.equal(json.ok, true);
    assert.ok(json.checks >= 10, `expected >=10 checks, got ${json.checks}`);
  });
});
