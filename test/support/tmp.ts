import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after } from "node:test";

/** Temp artifact root removed after the suite. */
export function tmpRoot(): string {
  const d = mkdtempSync(path.join(os.tmpdir(), "code-guard-test-"));
  after(() => rmSync(d, { recursive: true, force: true }));
  return d;
}
export const silentLogger = { info() {}, warn() {}, error() {}, debug() {} };
export function recordingLogger() {
  const warns: string[] = [];
  return { logger: { info() {}, warn: (m: string) => void warns.push(m), error: (m: string) => void warns.push(m), debug() {} }, warns };
}
