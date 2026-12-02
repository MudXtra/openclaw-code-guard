import { randomBytes } from "node:crypto";
import { link, mkdir, open, readFile, unlink } from "node:fs/promises";
import path from "node:path";
import { sha256Hex } from "./artifacts.ts";
import { codeGuardError } from "./types.ts";

/** Exact bulk-file name pattern: `code-guard-<32 lowercase hex>.json`. */
export const BULK_NAME = /^code-guard-[0-9a-f]{32}\.json$/;

export interface BulkBlock {
  /** Exact fence info string (text after the opening fence, trimmed). */
  info: string;
  /** base64 of the exact UTF-8 body bytes. */
  bodyBase64: string;
  /** 64 lowercase hex sha256 of the decoded body bytes. */
  sha256: string;
}

export interface BulkFile {
  version: 1;
  blocks: BulkBlock[];
}

export function newBulkFileName(): string {
  return `code-guard-${randomBytes(16).toString("hex")}.json`;
}

export function buildBulkFile(blocks: { info: string; body: string }[]): BulkFile {
  return {
    version: 1,
    blocks: blocks.map((b) => {
      const buf = Buffer.from(b.body, "utf8");
      return { info: b.info, bodyBase64: buf.toString("base64"), sha256: sha256Hex(buf) };
    }),
  };
}

export function serializeBulkFile(file: BulkFile): string {
  return JSON.stringify(file);
}

/**
 * Publish `content` at `<root>/<name>` exclusively and atomically: unique temp regular file
 * (exclusive create, mode 0600), write + fsync, hard-link into place (fails instead of replacing
 * an existing destination), unlink temp, fsync the directory, then read back and verify every
 * block hash. Any failure throws and cleans up the temp file; a partial file is never referenced.
 * Failures are content-free (rule 5): the error names the `storage` category only, never the
 * underlying errno, path or content.
 */
export async function publishFile(root: string, name: string, content: string): Promise<string> {
  const dest = path.join(root, name);
  const tmp = path.join(root, `.tmp-${name}.${randomBytes(4).toString("hex")}`);
  try {
    await mkdir(root, { recursive: true, mode: 0o700 });
  } catch {
    throw codeGuardError("storage");
  }
  let fh: Awaited<ReturnType<typeof open>>;
  try {
    fh = await open(tmp, "wx", 0o600);
  } catch {
    throw codeGuardError("storage");
  }
  try {
    await fh.writeFile(content, "utf8");
    await fh.sync();
  } catch {
    await unlink(tmp).catch(() => {});
    throw codeGuardError("storage");
  }
  await fh.close().catch(() => {});
  try {
    await link(tmp, dest); // exclusive: EEXIST if the destination already exists, never overwrites
  } catch {
    await unlink(tmp).catch(() => {});
    throw codeGuardError("storage");
  }
  await unlink(tmp).catch(() => {});
  try {
    const dirH = await open(root, "r");
    try {
      await dirH.sync();
    } finally {
      await dirH.close();
    }
  } catch {
    throw codeGuardError("storage");
  }
  let back: string;
  try {
    back = await readFile(dest, "utf8");
  } catch {
    throw codeGuardError("storage");
  }
  if (back !== content) throw codeGuardError("storage");
  return dest;
}

/** Publish a new uniquely named bulk file directly under `root`. */
export async function publishBulkFile(root: string, content: string): Promise<string> {
  // Validate the bulk shape before touching the fs; a malformed payload is a bug, not a write.
  try {
    const parsed = JSON.parse(content) as BulkFile;
    for (const b of parsed.blocks) {
      if (sha256Hex(Buffer.from(b.bodyBase64, "base64")) !== b.sha256) throw new Error("block hash mismatch");
    }
  } catch {
    throw codeGuardError("storage");
  }
  return publishFile(root, newBulkFileName(), content);
}
