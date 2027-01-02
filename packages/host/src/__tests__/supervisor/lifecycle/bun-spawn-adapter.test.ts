/**
 * Tests for `buildWorkerSpawn` (bun-spawn-adapter.ts) — the PURE argv + env
 * construction that is the seam where the supervisor's `WorkerSpawnSpec.extraEnv`
 * becomes the worker's `process.env`. Exercised directly (no Bun.spawn, no real
 * process), as the function's own doc intends.
 *
 * Covers the four invariants that would otherwise regress silently:
 *   1. Cross-tenant isolation: `extraEnv` is applied BEFORE the mandatory
 *      TENANT_ID/FUGUE_SECRETS_REF/WORKER_UDS_DIR bindings, so a stray/hostile
 *      `extraEnv` entry can NEVER override the tenant binding (security boundary).
 *   2. Socket consistency (C7): WORKER_UDS_DIR = dirname(spec.udsPath).
 *   3. Heap cap (AD-9): NODE_OPTIONS is APPENDED, not replaced.
 *   4. The `extraEnv` merge itself (FUGUE_MAX_QUEUED_RUNS + FUGUE_REDIS_ACL_*)
 *      lands in the child env, plus inherited-env passthrough.
 */

import { describe, test, expect } from "bun:test";
import { dirname } from "node:path";
import { markSecretsRef } from "../../../domain/tenant.js";
import { buildWorkerSpawn } from "../../../supervisor/lifecycle/bun-spawn-adapter.js";
import type { WorkerSpawnSpec } from "../../../supervisor/lifecycle/spawn-port.js";
import { tid } from "../../fixtures/tenant-id.js";

const spec = (overrides: Partial<WorkerSpawnSpec> = {}): WorkerSpawnSpec => ({
  tenant: tid("acme"),
  secretsRef: markSecretsRef("vault://acme/env"),
  workerEntry: "/app/worker-main.ts",
  udsPath: "/run/fugue/acme.sock",
  ...overrides,
});

describe("buildWorkerSpawn — argv", () => {
  test("argv is bun --no-env-file run <workerEntry>", () => {
    const plan = buildWorkerSpawn(spec({ workerEntry: "/app/worker-main.ts" }), {});
    expect(plan.cmd).toEqual(["bun", "--no-env-file", "run", "/app/worker-main.ts"]);
  });
});

describe("buildWorkerSpawn — mandatory per-worker bindings", () => {
  test("sets TENANT_ID, FUGUE_SECRETS_REF (reference only), WORKER_UDS_DIR", () => {
    const plan = buildWorkerSpawn(spec(), {});
    expect(plan.env.TENANT_ID).toBe("acme");
    expect(plan.env.FUGUE_SECRETS_REF).toBe("vault://acme/env");
    expect(plan.env.WORKER_UDS_DIR).toBe("/run/fugue");
  });

  test("WORKER_UDS_DIR = dirname(udsPath) for a non-default nested socket dir (C7)", () => {
    const udsPath = "/var/lib/fugue/sockets/acme.sock";
    const plan = buildWorkerSpawn(spec({ udsPath }), {});
    expect(plan.env.WORKER_UDS_DIR).toBe(dirname(udsPath));
    expect(plan.env.WORKER_UDS_DIR).toBe("/var/lib/fugue/sockets");
  });
});

describe("buildWorkerSpawn — inherited env & secret isolation (#229)", () => {
  test("strips supervisor-only secrets (ADMIN_TOKEN, bootstrap rosters/tokens, SUPERVISOR_*) while forwarding safe platform config", () => {
    const plan = buildWorkerSpawn(spec(), {
      REDIS_URL: "redis://localhost:6379",
      REALM_JWT_ISSUER: "https://idp.example.com/realms/main",
      ADMIN_TOKEN: "super-secret-admin-token",
      TENANTS_BOOTSTRAP: '[{"id":"victim"}]',
      TENANTS_BOOTSTRAP_PATH: "/etc/fugue/tenants.json",
      TEAM_TOKENS_BOOTSTRAP: '[{"team":"victim","token":"fug_secret"}]',
      TEAM_TOKENS_BOOTSTRAP_PATH: "/etc/fugue/tokens.json",
      SUPERVISOR_REDIS_ACL_ENABLED: "true",
      SUPERVISOR_MAX_LIVE_WORKERS: "10",
      SUPERVISOR_AUDIT_STREAM_MAXLEN: "250",
      CLI_LLM_DEFAULT_BACKEND: "claude",
      CLI_LLM_FALLBACK: "agy:gemini-2.5-pro",
      CLI_LLM_TIMEOUT_MS: "30000",
      UNSET: undefined,
    });
    expect(plan.env.REDIS_URL).toBe("redis://localhost:6379");
    expect(plan.env.REALM_JWT_ISSUER).toBe("https://idp.example.com/realms/main");
    expect("ADMIN_TOKEN" in plan.env).toBe(false);
    expect("TENANTS_BOOTSTRAP" in plan.env).toBe(false);
    expect("TENANTS_BOOTSTRAP_PATH" in plan.env).toBe(false);
    expect("TEAM_TOKENS_BOOTSTRAP" in plan.env).toBe(false);
    expect("TEAM_TOKENS_BOOTSTRAP_PATH" in plan.env).toBe(false);
    expect("SUPERVISOR_REDIS_ACL_ENABLED" in plan.env).toBe(false);
    expect("SUPERVISOR_MAX_LIVE_WORKERS" in plan.env).toBe(false);
    expect("SUPERVISOR_AUDIT_STREAM_MAXLEN" in plan.env).toBe(false);
    expect("CLI_LLM_DEFAULT_BACKEND" in plan.env).toBe(false);
    expect("CLI_LLM_FALLBACK" in plan.env).toBe(false);
    expect("CLI_LLM_TIMEOUT_MS" in plan.env).toBe(false);
    expect("UNSET" in plan.env).toBe(false);
  });

  test("strips supervisor Redis credentials from REDIS_URL when per-tenant ACL is active", () => {
    const plan = buildWorkerSpawn(
      spec({
        extraEnv: {
          FUGUE_REDIS_ACL_USERNAME: "fugue-tenant-acme",
          FUGUE_REDIS_ACL_PASSWORD: "minted-secret-256",
        },
      }),
      {
        REDIS_URL: "rediss://admin:top-secret-redis-pw@redis.internal:6380/2?password=query-pw&family=4",
      },
    );
    expect(plan.env.REDIS_URL).toBe("rediss://redis.internal:6380/2?family=4");
    expect(plan.env.REDIS_URL).not.toContain("admin");
    expect(plan.env.REDIS_URL).not.toContain("top-secret-redis-pw");
    expect(plan.env.REDIS_URL).not.toContain("query-pw");
  });

  test("drops an unparseable REDIS_URL rather than leaking raw credentials when ACL is active", () => {
    const plan = buildWorkerSpawn(
      spec({
        extraEnv: {
          FUGUE_REDIS_ACL_USERNAME: "fugue-tenant-acme",
          FUGUE_REDIS_ACL_PASSWORD: "minted-secret-256",
        },
      }),
      {
        REDIS_URL: "not-a-valid-url-with-admin:secret",
      },
    );
    expect("REDIS_URL" in plan.env).toBe(false);
  });

  test("derives a per-tenant FUGUE_SUPERVISOR_HMAC_KEY instead of forwarding the master key", () => {
    const masterKey = "master-supervisor-hmac-key";
    const acmePlan = buildWorkerSpawn(spec({ tenant: tid("acme") }), { FUGUE_SUPERVISOR_HMAC_KEY: masterKey });
    const globexPlan = buildWorkerSpawn(spec({ tenant: tid("globex") }), { FUGUE_SUPERVISOR_HMAC_KEY: masterKey });
    expect(acmePlan.env.FUGUE_SUPERVISOR_HMAC_KEY).toBeDefined();
    expect(acmePlan.env.FUGUE_SUPERVISOR_HMAC_KEY).not.toBe(masterKey);
    expect(acmePlan.env.FUGUE_SUPERVISOR_HMAC_KEY).not.toBe(globexPlan.env.FUGUE_SUPERVISOR_HMAC_KEY);
  });

  test("derives a per-tenant scoped FUGUE_TOKEN_STORE_KEYS instead of forwarding the master keyring", () => {
    const masterB64 = Buffer.alloc(32, 7).toString("base64");
    const masterJson = JSON.stringify({ active: "k1", keys: { k1: masterB64 } });
    const acmePlan = buildWorkerSpawn(spec({ tenant: tid("acme") }), { FUGUE_TOKEN_STORE_KEYS: masterJson });
    const globexPlan = buildWorkerSpawn(spec({ tenant: tid("globex") }), { FUGUE_TOKEN_STORE_KEYS: masterJson });
    expect(acmePlan.env.FUGUE_TOKEN_STORE_KEYS).toBeDefined();
    expect(acmePlan.env.FUGUE_TOKEN_STORE_KEYS).not.toContain(masterB64);
    expect(acmePlan.env.FUGUE_TOKEN_STORE_KEYS).not.toBe(globexPlan.env.FUGUE_TOKEN_STORE_KEYS);
    const parsed = JSON.parse(acmePlan.env.FUGUE_TOKEN_STORE_KEYS!) as { active: string; scope: string; keys: Record<string, string> };
    expect(parsed.active).toBe("k1");
    expect(parsed.scope).toBe("tenant");
    expect(parsed.keys.k1).toBeDefined();
  });

  test("strips an inherited ACL credential unless this spawn injects its own", () => {
    const plan = buildWorkerSpawn(spec(), {
      FUGUE_REDIS_ACL_USERNAME: "fugue-tenant-victim",
      FUGUE_REDIS_ACL_PASSWORD: "victim-secret",
      REDIS_URL: "redis://admin:master@localhost:6379",
    });
    expect("FUGUE_REDIS_ACL_USERNAME" in plan.env).toBe(false);
    expect("FUGUE_REDIS_ACL_PASSWORD" in plan.env).toBe(false);
    // Without an injected credential the URL is not treated as ACL-bound.
    expect(plan.env.REDIS_URL).toBe("redis://admin:master@localhost:6379");
  });

  test("mandatory bindings OVERRIDE a stale inherited TENANT_ID", () => {
    const plan = buildWorkerSpawn(spec({ tenant: tid("acme") }), {
      TENANT_ID: "stale-other-tenant",
    });
    expect(plan.env.TENANT_ID).toBe("acme");
  });
});

describe("buildWorkerSpawn — extraEnv merge", () => {
  test("merges FUGUE_MAX_QUEUED_RUNS and FUGUE_REDIS_ACL_* into the child env", () => {
    const plan = buildWorkerSpawn(
      spec({
        extraEnv: {
          FUGUE_MAX_QUEUED_RUNS: "7",
          FUGUE_REDIS_ACL_USERNAME: "fugue-tenant-acme",
          FUGUE_REDIS_ACL_PASSWORD: "minted-secret-256",
        },
      }),
      {},
    );
    expect(plan.env.FUGUE_MAX_QUEUED_RUNS).toBe("7");
    expect(plan.env.FUGUE_REDIS_ACL_USERNAME).toBe("fugue-tenant-acme");
    expect(plan.env.FUGUE_REDIS_ACL_PASSWORD).toBe("minted-secret-256");
  });

  test("SECURITY: a hostile extraEnv.TENANT_ID can NOT override the tenant binding", () => {
    const plan = buildWorkerSpawn(
      spec({ tenant: tid("acme"), extraEnv: { TENANT_ID: "victim" } }),
      {},
    );
    expect(plan.env.TENANT_ID).toBe("acme");
  });

  test("SECURITY: extraEnv can NOT override FUGUE_SECRETS_REF or WORKER_UDS_DIR", () => {
    const plan = buildWorkerSpawn(
      spec({
        secretsRef: markSecretsRef("vault://acme/env"),
        udsPath: "/run/fugue/acme.sock",
        extraEnv: {
          FUGUE_SECRETS_REF: "vault://victim/env",
          WORKER_UDS_DIR: "/tmp/attacker",
        },
      }),
      {},
    );
    expect(plan.env.FUGUE_SECRETS_REF).toBe("vault://acme/env");
    expect(plan.env.WORKER_UDS_DIR).toBe("/run/fugue");
  });
});

describe("buildWorkerSpawn — heap cap (AD-9)", () => {
  test("unset heapCapMb adds no NODE_OPTIONS", () => {
    const plan = buildWorkerSpawn(spec({ heapCapMb: undefined }), {});
    expect("NODE_OPTIONS" in plan.env).toBe(false);
  });

  test("sets --max-old-space-size when no NODE_OPTIONS inherited", () => {
    const plan = buildWorkerSpawn(spec({ heapCapMb: 512 }), {});
    expect(plan.env.NODE_OPTIONS).toBe("--max-old-space-size=512");
  });

  test("APPENDS the heap-cap flag, preserving inherited NODE_OPTIONS flags", () => {
    const plan = buildWorkerSpawn(spec({ heapCapMb: 512 }), {
      NODE_OPTIONS: "--enable-source-maps",
    });
    expect(plan.env.NODE_OPTIONS).toBe("--enable-source-maps --max-old-space-size=512");
  });

  test("does not double-add when inherited NODE_OPTIONS is empty string", () => {
    const plan = buildWorkerSpawn(spec({ heapCapMb: 256 }), { NODE_OPTIONS: "" });
    expect(plan.env.NODE_OPTIONS).toBe("--max-old-space-size=256");
  });
});
