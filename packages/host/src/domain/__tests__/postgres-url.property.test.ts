/**
 * `parsePostgresUrl`: what may be logged about a POSTGRES_URL never depends on
 * its credentials, escaped or not, and what the driver dials is the URL as given.
 */

import { describe, expect, it } from "bun:test";
import * as fc from "fast-check";
import { parseHostConfig } from "../config.js";
import { parsePostgresUrl } from "../postgres-url.js";

const credential = fc.string({ minLength: 1, maxLength: 20 });
const target = fc
  .tuple(
    fc.constantFrom("localhost", "db.example.com", "10.0.0.7", "[::1]"),
    fc.option(fc.integer({ min: 1, max: 65535 }), { nil: undefined }),
    fc.constantFrom("leads", "crm_eu", "a-b"),
  )
  .map(([host, port, database]) => `${host}${port === undefined ? "" : `:${port}`}/${database}`);

describe("parsePostgresUrl", () => {
  it("accepts any escaped credentials and shows only the target", async () => {
    await fc.assert(fc.property(fc.constantFrom("postgres", "postgresql"), credential, credential, target, (scheme, user, password, at) => {
      const raw = `${scheme}://${encodeURIComponent(user)}:${encodeURIComponent(password)}@${at}?sslmode=require`;
      expect(parsePostgresUrl(raw)).toEqual({ ok: true, value: { connectionString: raw, target: at } as never });
    }));
  });

  it("with unescaped credentials, shows the target or refuses without echoing anything", async () => {
    await fc.assert(
      fc.property(fc.constantFrom("", "1", "12/", "12?", "12#", "5432/x?"), credential, credential, target, (prefix, user, password, at) => {
        const parsed = parsePostgresUrl(`postgres://${user}:${prefix}${password}@${at}`);
        if (parsed.ok) expect(parsed.value.target).toBe(at);
        else expect(parsed.error).toEqual({ kind: "postgres-url-invalid" });
      }),
      { numRuns: 2_000 },
    );
  });

  it.each([
    "",
    "leads",
    "localhost:5432/leads",
    "https://u:p@db/leads",
    "postgres://u:p@db",
    "postgres://u:p@db/",
    "postgres://u:p@db/leads/extra",
    "postgres:///leads",
    "postgres://u:p@db/leads#x",
    "postgres://u:p@db/leads?host=other",
    "postgres://u:p@db/leads?h%6fst=other",
    "postgres://u:p@db/leads?sslmode=require&port=1",
    "postgres://u:p@db/leads?user=other",
    "postgres://u:p@db/leads?password=other",
  ])("refuses %p", (raw) => {
    expect(parsePostgresUrl(raw)).toEqual({ ok: false, error: { kind: "postgres-url-invalid" } });
  });
});

describe("POSTGRES_* in the host config", () => {
  const env = {
    DAGS_REPO_URL: "local",
    REDIS_URL: "redis://localhost:6379",
    ADMIN_TOKEN: "test-admin-token-long-enough",
    ANTHROPIC_API_KEY: "sk-ant-test-key",
  };

  it("refuses the boot naming the key, never the value", () => {
    const parsed = parseHostConfig({ ...env, POSTGRES_URL: "postgres://u:zq/pw@db/leads" });
    expect(parsed.ok).toBe(false);
    if (parsed.ok || parsed.error.kind !== "config-invalid") throw new Error("expected config-invalid");
    expect(parsed.error.message).toContain("POSTGRES_URL: must be postgres://");
    expect(parsed.error.message).not.toContain("zq");
  });

  it.each(["0", "1.5", "many"])("refuses POSTGRES_POOL_MAX=%s", (size) => {
    expect(parseHostConfig({ ...env, POSTGRES_POOL_MAX: size }).ok).toBe(false);
  });
});
