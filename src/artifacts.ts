import { createHash, randomBytes } from "node:crypto";
import { mkdir, readFile, rename, stat, utimes, writeFile, unlink } from "node:fs/promises";
import path from "node:path";

export function sha256Hex(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

const EXT: Record<string, string> = {
  typescript: "ts", ts: "ts", tsx: "tsx", javascript: "js", js: "js", jsx: "jsx", mjs: "mjs", cjs: "cjs",
  json: "json", jsonc: "json", json5: "json", python: "py", py: "py", sh: "sh", bash: "sh", zsh: "sh", shell: "sh",
  console: "sh", md: "md", markdown: "md", yaml: "yml", yml: "yml", toml: "toml", rust: "rs", rs: "rs", go: "go",
  java: "java", kotlin: "kt", kt: "kt", c: "c", cpp: "cpp", "c++": "cpp", h: "h", hpp: "hpp", csharp: "cs",
  cs: "cs", "c#": "cs", razor: "razor", html: "html", css: "css", scss: "scss", sql: "sql", diff: "diff",
  patch: "diff", xml: "xml", ini: "ini", text: "txt", txt: "txt", plaintext: "txt", ruby: "rb", rb: "rb",
  php: "php", swift: "swift", lua: "lua", powershell: "ps1", ps1: "ps1", dockerfile: "dockerfile",
};

/** Safe file extension (lower-case alnum only) for a fence language. */
export function extFor(lang: string): string {
  const l = lang.toLowerCase();
  const mapped = EXT[l];
  if (mapped) return mapped;
  return /^[a-z0-9]{1,6}$/.test(l) ? l : "txt";
}

/** Normalised language token for placeholders. */
export function langToken(lang: string): string {
  const l = lang.toLowerCase().replace(/^\{\.?/, "").replace(/\}$/, "");
  return /^[a-z0-9_+#.\-]{1,20}$/.test(l) ? l : "text";
}

export function resolveRoot(root: string): string {
  const home = process.env["HOME"] ?? "";
  const expanded = root === "~" ? home : root.startsWith("~/") ? path.join(home, root.slice(2)) : root;
  return path.resolve(expanded);
}

export function artifactPath(root: string, bucket: string, sha256: string, ext: string): string {
  return path.join(root, bucket, `${sha256}.${ext}`);
}

/** Idempotent, atomic, content-addressed write. Returns true if a new file was written. */
export async function writeArtifact(file: string, body: string): Promise<boolean> {
  const bytes = Buffer.from(body, "utf8");
  const want = sha256Hex(bytes);
  try {
    const st = await stat(file);
    if (st.size === bytes.length && sha256Hex(await readFile(file)) === want) {
      const now = new Date();
      await utimes(file, now, now).catch(() => {}); // reuse refreshes mtime so retention reflects use
      return false;
    }
  } catch {
    /* missing: write below */
  }
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    await writeFile(tmp, bytes, { mode: 0o600, flag: "wx" });
    await rename(tmp, file);
  } catch (e) {
    await unlink(tmp).catch(() => {});
    throw e;
  }
  return true;
}

/** Read an artifact and verify its bytes hash to `expectedSha`. Throws on mismatch. */
export async function readVerifiedArtifact(file: string, expectedSha: string): Promise<string> {
  const buf = await readFile(file);
  const got = sha256Hex(buf);
  if (got !== expectedSha) throw new Error(`artifact sha mismatch for ${file}: expected ${expectedSha}, got ${got}`);
  return buf.toString("utf8");
}
