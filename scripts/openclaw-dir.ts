/**
 * Locate the installed `openclaw` package: OPENCLAW_DIR if set, otherwise `<npm root -g>/openclaw`.
 * Returns the path even when nothing is installed there; callers check for existence.
 */
import { execFileSync } from "node:child_process";
import path from "node:path";

export function resolveOpenclawDir(): string {
  const fromEnv = process.env["OPENCLAW_DIR"];
  if (fromEnv) return fromEnv;
  try {
    const globalRoot = execFileSync("npm", ["root", "-g"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    if (globalRoot) return path.join(globalRoot, "openclaw");
  } catch {
    // npm not on PATH: fall through to the placeholder below
  }
  return path.join("node_modules", "openclaw");
}
