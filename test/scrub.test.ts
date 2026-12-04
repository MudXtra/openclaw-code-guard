import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { describe, it } from "node:test";
import { scanForSecrets, scrubText, scrubValue, shannon } from "../scripts/scrub.ts";

// Secret-looking fixtures are assembled at runtime so the repository itself never contains token-shaped literals.
const j = (...p: string[]) => p.join("");
const FAKE = {
  openai: j("sk", "-", "proj", "-", "A1b2C3d4E5f6G7h8I9j0K1l2M3n4"),
  ghp: j("gh", "p_", "0123456789abcdefghijABCDEFGHIJ012345"),
  aws: j("AK", "IA", "ABCDEFGHIJKLMNOP"),
  google: j("AI", "za", "SyA1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q"),
  jwt: j("ey", "JhbGciOiJIUzI1NiJ9", ".", "eyJzdWIiOiIxMjM0NTY3ODkwIn0", ".", "SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV"),
  slack: j("xo", "xb-", "1234567890-abcdefghijkl"),
  tg: j("123456789", ":", "AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw"),
  hex: "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08",
  pem: j("-----BEGIN ", "RSA PRIVATE KEY", "-----\nMIIEowIBAAKCAQEA\nabcdef\n-----END ", "RSA PRIVATE KEY", "-----"),
};

describe("scrubber", () => {
  it("redacts provider tokens, JWTs, bot tokens, PEM blocks", () => {
    for (const [k, v] of Object.entries(FAKE)) {
      if (k === "hex") continue;
      const out = scrubText(`before ${v} after`);
      assert.ok(!out.includes(v), `${k} removed: ${out}`);
      assert.match(out, /<REDACTED:/);
    }
  });
  it("redacts secret assignments in env, JSON and code forms but keeps the key names", () => {
    const out = scrubText(['PASSWORD=hunter22xyz', '"api_key": "abcd1234efgh"', "const token = 'zzzzzzzz-1111'", "DB_PASSWD: s3cr3tvalue", "GATEWAY_TOKEN=abcdef123456"].join("\n"));
    for (const bad of ["hunter22xyz", "abcd1234efgh", "zzzzzzzz-1111", "s3cr3tvalue", "abcdef123456"]) assert.ok(!out.includes(bad), bad);
    assert.match(out, /PASSWORD=<REDACTED:secret>/);
    assert.match(out, /"api_key": <REDACTED:secret>/);
  });
  it("redacts emails, IPv4/IPv6, phone numbers; keeps loopback", () => {
    const out = scrubText("mail jane.doe@corp.example.org from 10.1.2.3 and 192.168.0.44, v6 fe80:0:0:0:1:2:3:4, call (512) 555-0147 or +1 415-555-2671; lo 127.0.0.1");
    assert.ok(!/jane\.doe|10\.1\.2\.3|192\.168|fe80|512\) 555|415-555/.test(out), out);
    assert.match(out, /127\.0\.0\.1/);
    assert.match(out, /203\.0\.113\.\d+/);
  });
  it("is stable: the same IP maps to the same replacement", () => {
    assert.equal(scrubText("10.9.8.7 / 10.9.8.7"), scrubText("10.9.8.7").repeat(1) + " / " + scrubText("10.9.8.7"));
  });
  it("rewrites private paths and the local username; URL credentials", () => {
    const out = scrubText("cd /home/alice/work && ls ~/ExampleVault/Notes /Users/bob/x; USER=carol https://u:pw1234@host.example/x", { username: "carol", privateNames: ["ExampleVault"] });
    assert.ok(!/alice|bob|carol|ExampleVault|pw1234/.test(out), out);
    assert.match(out, /\/home\/user\/work/);
  });
  it("replaces long hex with same-length hex (shape preserved) and entropy tokens", () => {
    const out = scrubText(`sha ${FAKE.hex} and blob ${createHash("sha256").update("fixture-1").digest("base64url")}`);
    assert.ok(!out.includes(FAKE.hex));
    const m = /sha ([0-9a-f]+)/.exec(out)!;
    assert.equal(m[1]!.length, 64);
    assert.match(out, /<REDACTED:entropy>/);
  });
  it("leaves ordinary code, short ids, UUIDs and file paths alone", () => {
    const code = "export function add(a: number, b: number) { return a + b; } // /repo/src/a/b/c.ts id 3ddfea28-1072-4056-bf44-731cccbc1ec1";
    assert.equal(scrubText(code), code);
  });
  it("scrubValue walks nested JSON string leaves only", () => {
    const v = scrubValue({ role: "user", content: [{ type: "text", text: `key ${FAKE.openai}` }], n: 3 });
    assert.ok(!JSON.stringify(v).includes(FAKE.openai));
    assert.equal(v.n, 3);
    assert.equal(v.role, "user");
  });
});

describe("secret scan", () => {
  it("flags unscrubbed secrets of every class", () => {
    for (const [k, v] of Object.entries(FAKE)) {
      if (k === "hex") continue;
      assert.ok(scanForSecrets(`x ${v} y`).length > 0, `scan catches ${k}`);
    }
    assert.ok(scanForSecrets("write to bob@corp.example.org").length > 0);
    assert.ok(scanForSecrets("host 10.20.30.40").length > 0);
    assert.ok(scanForSecrets("call 512-555-0147").length > 0);
    assert.ok(scanForSecrets("/home/alice/x").length > 0);
    assert.ok(scanForSecrets("password=abcdef123").length > 0);
  });
  it("is clean on scrubbed text", () => {
    const opts = { username: "carol", privateNames: ["ExampleVault"] };
    const dirty = Object.values(FAKE).join("\n") + "\nbob@corp.example.org 10.20.30.40 512-555-0147 /home/alice/x password=abcdef123 ExampleVault";
    assert.deepEqual(scanForSecrets(scrubText(dirty, opts), opts), []);
  });
  it("shannon entropy sanity", () => {
    assert.ok(shannon("aaaaaaaa") < 0.1);
    assert.ok(shannon("aB3xK9qZ7pLm2NvT") > 3.5);
  });
});
