import { createHash } from "node:crypto";
import path from "node:path";
import { CodeGuardError } from "./types.ts";

export function sha256Hex(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

/**
 * Expand a leading `~` and validate the result (review L2).
 *
 * `~` and `~/...` are expanded; `~` alone is HOME and is refused. Refused roots: any relative
 * path, `/`, the user's HOME, and any other ancestor of `~/.openclaw` - an over-broad root such
 * as an agent workspace would otherwise sweep unrelated files that merely look like code-guard
 * artifacts. The default root and any path under `~/.openclaw` are accepted, as are other
 * absolute paths. Refusal throws CodeGuardError (category config); otherwise the absolute,
 * normalized path is returned.
 */
export function resolveRoot(root: string): string {
  const home = process.env["HOME"] ?? "";
  const trimmed = root.trim();
  if (trimmed === "") throw new CodeGuardError("code-guard config: artifactRoot must be a non-empty string", "config");
  const expanded = trimmed === "~" ? home : trimmed.startsWith("~/") ? path.join(home, trimmed.slice(2)) : trimmed;
  if (!path.isAbsolute(expanded)) {
    throw new CodeGuardError(`code-guard config: artifactRoot must be absolute or ~-prefixed (got "${root}")`, "config");
  }
  const abs = path.resolve(expanded);
  if (abs === path.sep) {
    throw new CodeGuardError(`code-guard config: artifactRoot refuses the filesystem root "${abs}"`, "config");
  }
  if (home !== "" && abs === path.resolve(home)) {
    throw new CodeGuardError(`code-guard config: artifactRoot refuses the user's home directory "${abs}"`, "config");
  }
  const openclawDir = path.resolve(home, ".openclaw");
  const rel = path.relative(abs, openclawDir);
  if (rel.length > 0 && !rel.startsWith("..") && !path.isAbsolute(rel)) {
    throw new CodeGuardError(`code-guard config: artifactRoot refuses an ancestor of ${openclawDir} (got "${abs}")`, "config");
  }
  return abs;
}
