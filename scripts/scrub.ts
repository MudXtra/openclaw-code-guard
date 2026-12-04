/**
 * Transcript scrubber + independent secret scan for the gitignored corpus/real/ files.
 *
 * scrubText() rewrites, in order:
 *   1. PEM private-key blocks                         -> <REDACTED:pem>
 *   2. provider tokens (sk-, ghp_, xox*, AIza, AKIA, JWT, npm_, discord/telegram bot tokens, Bearer ...) -> <REDACTED:token>
 *   3. credentials in URLs (scheme://user:pass@host)   -> scheme://<REDACTED:cred>@host
 *   4. secret-looking assignments (password=..., "api_key": "...", FOO_TOKEN=...) -> value replaced by <REDACTED:secret>
 *   5. e-mail addresses                                -> redacted@example.com
 *   6. IPv4 (except 127.0.0.1 / 0.0.0.0) / IPv6        -> 203.0.113.N (doc range, stable per address) / 2001:db8::N
 *   7. phone numbers (NANP + E.164)                    -> 555-0100
 *   8. private paths / identities: /home/<u>, /Users/<u>, the local username -> user; any extra private names
 *      (opts.privateNames, default: comma-separated CODE_GUARD_PRIVATE_NAMES) -> <REDACTED:name>
 *   9. long hex strings (>= 32 chars: hashes, keys)    -> same-length hex derived from the original (shape kept)
 *  10. long high-entropy tokens (>= 20 chars, letters+digits, Shannon >= 3.9, not a lowercase slug/path/hex) -> <REDACTED:entropy>
 *
 * scanForSecrets() is a separate, broader pass over the *scrubbed* text; any hit fails the run.
 * It is a heuristic, not a proof: see REPORT.md "Real corpus" for the stated limits.
 */
import { createHash } from "node:crypto";
import os from "node:os";

export interface ScrubOptions {
  /** Local account name to rewrite. Default: $USER, else the OS account name. */
  username?: string;
  /** Extra private names (vault, host, project names ...) to remove. Default: CODE_GUARD_PRIVATE_NAMES, comma-separated. */
  privateNames?: string[];
}

function localUsername(): string {
  const fromEnv = process.env["USER"];
  if (fromEnv) return fromEnv;
  try {
    return os.userInfo().username;
  } catch {
    return "";
  }
}

function privateNamesOf(opts: ScrubOptions): string[] {
  const names = opts.privateNames ?? (process.env["CODE_GUARD_PRIVATE_NAMES"] ?? "").split(",");
  return names.map((n) => n.trim()).filter((n) => n.length > 0);
}

const literal = (s: string) => new RegExp(s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi");

const TOKEN_PATTERNS: [string, RegExp][] = [
  ["pem", /-----BEGIN [A-Z ]*(?:PRIVATE KEY|CERTIFICATE|PGP PRIVATE KEY BLOCK)-----[\s\S]*?(?:-----END [A-Z ]*-----|$)/g],
  ["token", /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{16,}/g],
  ["token", /\bgh[pousr]_[A-Za-z0-9]{20,}/g],
  ["token", /\bgithub_pat_[A-Za-z0-9_]{20,}/g],
  ["token", /\bxox[abprs]-[A-Za-z0-9-]{10,}/g],
  ["token", /\bAIza[0-9A-Za-z_-]{30,}/g],
  ["token", /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g],
  ["token", /\bya29\.[A-Za-z0-9_-]{20,}/g],
  ["token", /\bnpm_[A-Za-z0-9]{30,}/g],
  ["token", /\bops_[A-Za-z0-9+/=_-]{20,}/g],
  ["token", /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g],
  ["token", /\b[MN][A-Za-z\d]{23,25}\.[\w-]{6}\.[\w-]{27,}/g],
  ["token", /\b\d{8,10}:[A-Za-z0-9_-]{35}\b/g],
  ["token", /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}/gi],
  ["token", /\bBasic\s+[A-Za-z0-9+/=]{16,}/g],
];

const URL_CRED = /\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@:'"]+:[^\s/@'"]+@/gi;

const SECRET_NAME = "(?:[A-Za-z0-9_.-]*(?:password|passwd|passphrase|secret|token|api[_-]?key|apikey|auth|credential|private[_-]?key|access[_-]?key|session[_-]?key|client[_-]?secret)[A-Za-z0-9_.-]*|pwd)";
const SECRET_ASSIGN = new RegExp(`(["']?${SECRET_NAME}["']?\\s*[:=]\\s*)(?:"[^"\\n]{4,}"|'[^'\\n]{4,}'|[^\\s"',;)\\]}]{6,})`, "gi");

const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g;
const IPV4 = /(?<![\d.])(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)(?![\d.])/g;
const IPV6 = /(?<![0-9A-Fa-f:])(?:(?:[0-9A-Fa-f]{1,4}:){7}[0-9A-Fa-f]{1,4}|(?:[0-9A-Fa-f]{1,4}:){1,6}(?::[0-9A-Fa-f]{1,4}){1,6}|::(?:[0-9A-Fa-f]{1,4}:){0,5}[0-9A-Fa-f]{1,4}|(?:[0-9A-Fa-f]{1,4}:){1,7}:)(?![0-9A-Fa-f:])/g;
const PHONE = /(?<![\w.])(?:\+\d{1,3}[-. ]?)?(?:\(\d{3}\)\s?|\d{3}[-. ])\d{3}[-. ]\d{4}(?![\w])/g;
const HEX_LONG = /\b[0-9a-fA-F]{32,}\b/g;
const ENTROPY_TOKEN = /[A-Za-z0-9+/_=-]{20,}/g;

export function shannon(s: string): number {
  const freq = new Map<string, number>();
  for (const c of s) freq.set(c, (freq.get(c) ?? 0) + 1);
  let h = 0;
  for (const n of freq.values()) {
    const p = n / s.length;
    h -= p * Math.log2(p);
  }
  return h;
}

function stableN(s: string, mod: number): number {
  return (parseInt(createHash("sha256").update(s).digest("hex").slice(0, 8), 16) % mod) + 1;
}

function fakeHex(orig: string): string {
  let out = "";
  let i = 0;
  while (out.length < orig.length) out += createHash("sha256").update(orig + ":" + i++).digest("hex");
  const s = out.slice(0, orig.length);
  return orig === orig.toUpperCase() && /[A-F]/.test(orig) ? s.toUpperCase() : s;
}

const MARK = /<REDACTED:[a-z]+>/g;

/** Shared by scrub and scan: looks like a random credential-ish token (not a slug, path, hex hash, or identifier). */
export function looksRandom(tok: string, minLen: number, minEntropy: number): boolean {
  if (tok.length < minLen) return false;
  if (!/[A-Za-z]/.test(tok) || !/\d/.test(tok)) return false;
  if (/^[0-9a-fA-F]+$/.test(tok)) return false; // hex is handled by fakeHex
  if (tok.includes("/") && tok.split("/").length > 2) return false; // file-path-like
  if (/^[a-z0-9]+(?:[-_.\/][a-z0-9]+)+$/.test(tok)) return false; // lowercase slug / path segment chain
  return shannon(tok) >= minEntropy;
}

export function scrubText(input: string, opts: ScrubOptions = {}): string {
  const user = opts.username ?? localUsername();
  let s = input;
  for (const [kind, re] of TOKEN_PATTERNS) s = s.replace(re, `<REDACTED:${kind}>`);
  s = s.replace(URL_CRED, "$1<REDACTED:cred>@");
  s = s.replace(SECRET_ASSIGN, (_m, lead: string) => `${lead}<REDACTED:secret>`);
  s = s.replace(EMAIL, "redacted@example.com");
  s = s.replace(IPV4, (ip) => (ip === "127.0.0.1" || ip === "0.0.0.0" ? ip : `203.0.113.${stableN(ip, 250)}`));
  s = s.replace(IPV6, (ip) => (ip === "::1" || ip === "::" ? ip : `2001:db8::${stableN(ip, 9000).toString(16)}`));
  s = s.replace(PHONE, "555-0100");
  s = s.replace(/\/home\/[A-Za-z0-9_.-]+/g, "/home/user").replace(/\/Users\/[A-Za-z0-9_.-]+/g, "/Users/user");
  if (user) s = s.replace(new RegExp(user.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi"), (m) => (m[0] === m[0]!.toUpperCase() ? "User" : "user"));
  for (const name of privateNamesOf(opts)) s = s.replace(literal(name), "<REDACTED:name>");
  s = s.replace(HEX_LONG, (h) => fakeHex(h));
  s = s.replace(ENTROPY_TOKEN, (t) => (looksRandom(t, 20, 3.9) ? "<REDACTED:entropy>" : t));
  return s;
}

export interface ScanHit {
  kind: string;
  sample: string;
}

/** Independent, broader pass. Returns every secret-like hit left in already-scrubbed text. */
export function scanForSecrets(text: string, opts: ScrubOptions = {}): ScanHit[] {
  const user = opts.username ?? localUsername();
  const hits: ScanHit[] = [];
  const t = text.replace(MARK, "REDACTED");
  const add = (kind: string, re: RegExp, filter: (m: string) => boolean = () => true) => {
    for (const m of t.matchAll(re)) if (filter(m[0])) hits.push({ kind, sample: m[0].slice(0, 12) + "…" });
  };
  for (const [kind, re] of TOKEN_PATTERNS) add(kind, new RegExp(re.source, re.flags));
  add("url-credential", new RegExp(URL_CRED.source.replace("\\b", "\\b"), "gi"), (m) => !m.includes("<REDACTED"));
  add("secret-assignment", new RegExp(SECRET_ASSIGN.source, "gi"), (m) => !/<REDACTED|redacted/i.test(m));
  add("email", EMAIL, (m) => m !== "redacted@example.com" && !/^redacted@/i.test(m));
  add("ipv4", IPV4, (m) => m !== "127.0.0.1" && m !== "0.0.0.0" && !m.startsWith("203.0.113."));
  add("ipv6", IPV6, (m) => m !== "::1" && m !== "::" && !m.startsWith("2001:db8::"));
  add("phone", PHONE, (m) => m !== "555-0100");
  add("private-path", /\/home\/(?!user\b)[A-Za-z0-9_.-]+|\/Users\/(?!user\b)[A-Za-z0-9_.-]+/g);
  if (user) add("username", new RegExp(user.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi"));
  for (const name of privateNamesOf(opts)) add("private-name", literal(name));
  // hex that survived (fakeHex output is accepted: it is derived, not original) -> only flag if matches an original shape we cannot tell apart,
  // so the scan instead flags *non-hex* high-entropy tokens and very long base64 runs.
  add("high-entropy", /[A-Za-z0-9+/_=-]{20,}/g, (m) => looksRandom(m, 20, 3.9));
  add("base64-blob", /[A-Za-z0-9+/]{200,}={0,2}/g);
  return hits;
}

const SECRET_KEY = new RegExp(`^${SECRET_NAME}$`, "i");

/** Scrub every string leaf of a JSON value; a string under a secret-named key is replaced wholesale. */
export function scrubValue<T>(v: T, opts: { username?: string } = {}): T {
  if (typeof v === "string") return scrubText(v, opts) as unknown as T;
  if (Array.isArray(v)) return v.map((x) => scrubValue(x, opts)) as unknown as T;
  if (v && typeof v === "object") {
    return Object.fromEntries(
      Object.entries(v as Record<string, unknown>).map(([k, x]) => [
        k,
        typeof x === "string" && x.length >= 4 && SECRET_KEY.test(k) ? "<REDACTED:secret>" : scrubValue(x, opts),
      ]),
    ) as T;
  }
  return v;
}
