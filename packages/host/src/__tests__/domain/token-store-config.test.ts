/**
 * FUGUE_TOKEN_STORE_KEYS and FUGUE_TOKEN_STORE_LEGACY_READ (ADR-0113): parsed
 * at boot into the host's token digest posture; a malformed keyring, or legacy
 * read off without one, refuses the boot.
 */

import { describe, expect, it } from "bun:test";
import { parseHostConfig, tokenDigestPostureOf } from "../../domain/config.js";

const baseEnv = {
  DAGS_REPO_URL: "https://github.com/org/dags.git",
  REDIS_URL: "redis://localhost:6379",
  ADMIN_TOKEN: "test-admin-token-long-enough",
  ANTHROPIC_API_KEY: "sk-ant-test-key",
};

const KEY = Buffer.alloc(32, 4).toString("base64");
const OLD_KEY = Buffer.alloc(32, 8).toString("base64");

const refusal = (env: Record<string, string>): string => {
  const parsed = parseHostConfig({ ...baseEnv, ...env });
  if (parsed.ok) throw new Error("expected the config to be refused");
  expect(parsed.error.kind).toBe("config-invalid");
  return (parsed.error as { message: string }).message;
};

describe("token store config — posture", () => {
  it("unset: the store is unkeyed SHA-256, and legacy read defaults on", () => {
    const parsed = parseHostConfig(baseEnv);
    if (!parsed.ok) throw new Error("base config parses");
    expect(parsed.value.FUGUE_TOKEN_STORE_LEGACY_READ).toBe(true);
    expect(tokenDigestPostureOf(parsed.value)).toEqual({ kind: "unkeyed" });
  });

  it("a keyring: the store is keyed under its active kid, reading every kid and legacy records", () => {
    const parsed = parseHostConfig({
      ...baseEnv,
      FUGUE_TOKEN_STORE_KEYS: JSON.stringify({ active: "2026-12", keys: { "2026-12": KEY, "2026-06": OLD_KEY } }),
    });
    if (!parsed.ok) throw new Error(JSON.stringify(parsed.error));
    const posture = tokenDigestPostureOf(parsed.value);
    if (posture.kind !== "keyed") throw new Error("expected a keyed posture");
    expect(posture.legacyRead).toBe(true);
    expect(posture.keyring.active).toBe("2026-12" as typeof posture.keyring.active);
    expect([...posture.keyring.keys.keys()].sort()).toEqual(["2026-06", "2026-12"] as typeof posture.keyring.active[]);
  });

  it("a keyring with legacy read off: the store reads no SHA-256 record", () => {
    const parsed = parseHostConfig({
      ...baseEnv,
      FUGUE_TOKEN_STORE_KEYS: JSON.stringify({ active: "k1", keys: { k1: KEY } }),
      FUGUE_TOKEN_STORE_LEGACY_READ: "false",
    });
    if (!parsed.ok) throw new Error(JSON.stringify(parsed.error));
    expect(tokenDigestPostureOf(parsed.value)).toMatchObject({ kind: "keyed", legacyRead: false });
  });
});

describe("token store config — boot refusals", () => {
  it("refuses legacy read off without a keyring", () => {
    expect(refusal({ FUGUE_TOKEN_STORE_LEGACY_READ: "false" })).toContain("FUGUE_TOKEN_STORE_LEGACY_READ=false needs FUGUE_TOKEN_STORE_KEYS");
  });

  it.each([
    ["not JSON", "{active:", /must be valid JSON/],
    ["not the keyring shape", JSON.stringify({ active: "k1" }), /must be a JSON object/],
    ["an unknown field", JSON.stringify({ active: "k1", keys: { k1: KEY }, extra: 1 }), /must be a JSON object/],
    ["no keys", JSON.stringify({ active: "k1", keys: {} }), /at least one key/],
    ["an active kid that is not a key", JSON.stringify({ active: "k2", keys: { k1: KEY } }), /active kid 'k2'/],
    ["a key of the wrong length", JSON.stringify({ active: "k1", keys: { k1: Buffer.alloc(16).toString("base64") } }), /exactly 32 bytes/],
    ["a kid with a colon", JSON.stringify({ active: "a:b", keys: { "a:b": KEY } }), /kids must each be/],
  ])("refuses a keyring with %s, never echoing a key", (_label, value, message) => {
    const text = refusal({ FUGUE_TOKEN_STORE_KEYS: value });
    expect(text).toMatch(message);
    expect(text).not.toContain(KEY);
  });

  it("refuses a legacy-read value that is not a boolean", () => {
    expect(refusal({ FUGUE_TOKEN_STORE_LEGACY_READ: "maybe" })).toContain("FUGUE_TOKEN_STORE_LEGACY_READ");
  });
});
