import { createHash } from "node:crypto";
import path from "node:path";

export function sha256Hex(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

/** Expand a leading `~` and resolve to an absolute path. */
export function resolveRoot(root: string): string {
  const home = process.env["HOME"] ?? "";
  const expanded = root === "~" ? home : root.startsWith("~/") ? path.join(home, root.slice(2)) : root;
  return path.resolve(expanded);
}
