import { describe, it, expect } from "bun:test";
import * as fc from "fast-check";
import { DEFAULT_FAN_CONCURRENCY_CAP, fanConcurrencyCap } from "@fuguejs/framework";
import type { FanConcurrencyCap } from "@fuguejs/framework";
import { parseHostConfig, parseFugueYaml } from "../domain/config.js";
import { MAX_DRAIN_TIMEOUT_MS } from "../domain/drain-budget.js";
import { markTeam } from "../domain/auth.js";
import type { AgentClientId } from "../domain/auth.js";
import { hostErrorMessage } from "./fixtures/host-error-message.js";

/** An AGENT_CLIENT_SCOPES key as the parsed config holds it: an agent client id. */
const MAIL_AGENT = "fugue-agent-mail" as AgentClientId;

describe("HostConfigSchema", () => {
  const validEnv = {
    DAGS_REPO_URL: "https://github.com/org/dags.git",
    REDIS_URL: "redis://localhost:6379",
    ADMIN_TOKEN: "test-admin-token-long-enough",
    ANTHROPIC_API_KEY: "sk-ant-test-key",
  };

  it("parses valid environment with only required fields", () => {
    const result = parseHostConfig(validEnv);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.DAGS_REPO_URL).toBe("https://github.com/org/dags.git");
    expect(result.value.REDIS_URL).toBe("redis://localhost:6379");
  });

  it("applies sensible defaults for all optional fields (FR-013)", () => {
    const result = parseHostConfig(validEnv);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const c = result.value;
    expect(c.DAGS_REPO_BRANCH).toBe("main");
    expect(c.DAGS_POLL_INTERVAL_MS).toBe(30_000);
    expect(c.PORT).toBe(3000);
    expect(c.MAX_GLOBAL_CONCURRENCY).toBe(50);
    expect(c.DEFAULT_DAG_CONCURRENCY).toBe(10);
    expect(c.DEFAULT_DAG_TIMEOUT_MS).toBe(60_000);
    expect(c.MAX_DAG_TIMEOUT_MS).toBe(120_000);
    expect(c.DRAIN_TIMEOUT_MS).toBe(30_000);
    expect(c.LLM_PROVIDER).toBe("anthropic");
    expect(c.CIRCUIT_BREAKER_THRESHOLD).toBe(5);
    expect(c.CIRCUIT_BREAKER_WINDOW_MS).toBe(60_000);
    expect(c.DEFAULT_CACHE_TTL_MS).toBe(300_000);
    expect(c.DEFAULT_CHECKPOINT_TTL_MS).toBe(86_400_000);
    expect(c.HITL_RECONCILE_INTERVAL_MS).toBe(30_000);
  });

  it("defaults the deregistered-tenant grace window to seven days (FR-030)", () => {
    // The supervisor's grace-purge sweep reads this default; a shorter one would
    // purge a deregistered tenant's footprint early.
    const result = parseHostConfig(validEnv);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.SUPERVISOR_GRACE_WINDOW_MS).toBe(7 * 24 * 60 * 60 * 1000);
  });

  it("accepts the longest drain whose stop budget a timer can wait out, and refuses one more", () => {
    // A timer fires at once when its delay is too long, so an accepted value would kill draining workers.
    expect(parseHostConfig({ ...validEnv, DRAIN_TIMEOUT_MS: String(MAX_DRAIN_TIMEOUT_MS) }).ok).toBe(true);
    expect(parseHostConfig({ ...validEnv, DRAIN_TIMEOUT_MS: String(MAX_DRAIN_TIMEOUT_MS + 1) }).ok).toBe(false);
  });

  it("parses a bounded HITL reconciliation interval and rejects a hot loop", () => {
    const parsed = parseHostConfig({ ...validEnv, HITL_RECONCILE_INTERVAL_MS: "1500" });
    expect(parsed.ok && parsed.value.HITL_RECONCILE_INTERVAL_MS).toBe(1500);
    expect(parseHostConfig({ ...validEnv, HITL_RECONCILE_INTERVAL_MS: "999" }).ok).toBe(false);
  });

  it("rejects missing DAGS_REPO_URL", () => {
    const result = parseHostConfig({ REDIS_URL: "redis://localhost:6379", ADMIN_TOKEN: "test-admin-token-long-enough" });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.kind).toBe("config-invalid");
    if (result.error.kind !== "config-invalid") return;
    expect(result.error.message).toContain("DAGS_REPO_URL");
  });

  it("rejects missing REDIS_URL (FR-006)", () => {
    const result = parseHostConfig({ DAGS_REPO_URL: "https://github.com/org/dags.git", ADMIN_TOKEN: "test-admin-token-long-enough" });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.kind).toBe("config-invalid");
    if (result.error.kind !== "config-invalid") return;
    expect(result.error.message).toContain("REDIS_URL");
  });

  it("rejects missing both required fields", () => {
    const result = parseHostConfig({});
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.kind).toBe("config-invalid");
  });

  it("coerces string numbers for PORT", () => {
    const result = parseHostConfig({ ...validEnv, PORT: "8080" });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.PORT).toBe(8080);
  });

  it("accepts DOCUMENTS_ADAPTER=fs with a root dir (ADR-0052)", () => {
    const result = parseHostConfig({ ...validEnv, DOCUMENTS_ADAPTER: "fs", DOCUMENTS_FS_ROOT: "/data/reports" });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.DOCUMENTS_ADAPTER).toBe("fs");
    expect(result.value.DOCUMENTS_FS_ROOT).toBe("/data/reports");
  });

  it("rejects DOCUMENTS_ADAPTER=fs without DOCUMENTS_FS_ROOT", () => {
    const result = parseHostConfig({ ...validEnv, DOCUMENTS_ADAPTER: "fs" });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.kind).toBe("config-invalid");
    if (result.error.kind !== "config-invalid") return;
    expect(result.error.message).toContain("DOCUMENTS_FS_ROOT");
  });

  it("leaves documents capability unconfigured by default", () => {
    const result = parseHostConfig(validEnv);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.DOCUMENTS_ADAPTER).toBeUndefined();
  });

  it("accepts DOCUMENTS_ADAPTER=ms-graph with the three credentials (resolve paths default off)", () => {
    const result = parseHostConfig({
      ...validEnv,
      DOCUMENTS_ADAPTER: "ms-graph",
      MSGRAPH_TENANT_ID: "tenant-1",
      MSGRAPH_CLIENT_ID: "client-1",
      MSGRAPH_CLIENT_SECRET: "secret-1",
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.DOCUMENTS_ADAPTER).toBe("ms-graph");
    expect(result.value.MSGRAPH_TENANT_ID).toBe("tenant-1");
    expect(result.value.MSGRAPH_RESOLVE_PATHS).toBe(false);
  });

  it("rejects DOCUMENTS_ADAPTER=ms-graph missing any credential (fail-closed at boot)", () => {
    const result = parseHostConfig({
      ...validEnv,
      DOCUMENTS_ADAPTER: "ms-graph",
      MSGRAPH_TENANT_ID: "tenant-1",
      MSGRAPH_CLIENT_ID: "client-1",
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.kind).toBe("config-invalid");
    if (result.error.kind !== "config-invalid") return;
    expect(result.error.message).toContain("MSGRAPH_CLIENT_SECRET");
  });

  it("coerces MSGRAPH_RESOLVE_PATHS string tokens and rejects typos (fail-closed-loud)", () => {
    const base = {
      ...validEnv,
      DOCUMENTS_ADAPTER: "ms-graph",
      MSGRAPH_TENANT_ID: "t",
      MSGRAPH_CLIENT_ID: "c",
      MSGRAPH_CLIENT_SECRET: "s",
    };
    for (const v of ["true", "1"]) {
      const r = parseHostConfig({ ...base, MSGRAPH_RESOLVE_PATHS: v });
      expect(r.ok).toBe(true);
      if (r.ok) expect(r.value.MSGRAPH_RESOLVE_PATHS).toBe(true);
    }
    const off = parseHostConfig({ ...base, MSGRAPH_RESOLVE_PATHS: "false" });
    expect(off.ok).toBe(true);
    if (off.ok) expect(off.value.MSGRAPH_RESOLVE_PATHS).toBe(false);
    // A typo'd `yes`/`on` is REJECTED at boot rather than silently off — same
    // fail direction as SUPERVISOR_REDIS_ACL_ENABLED.
    expect(parseHostConfig({ ...base, MSGRAPH_RESOLVE_PATHS: "yes" }).ok).toBe(false);
  });

  const msGraphEnv = {
    ...validEnv,
    DOCUMENTS_ADAPTER: "ms-graph",
    MSGRAPH_TENANT_ID: "t",
    MSGRAPH_CLIENT_ID: "c",
    MSGRAPH_CLIENT_SECRET: "s",
  };

  it("accepts HTTPS sovereign-cloud MS Graph endpoint overrides", () => {
    const result = parseHostConfig({
      ...msGraphEnv,
      MSGRAPH_BASE_URL: "https://graph.microsoft.us/v1.0",
      MSGRAPH_TOKEN_URL: "https://login.microsoftonline.us/t/oauth2/v2.0/token",
    });
    expect(result.ok).toBe(true);
  });

  it("rejects non-URL and cleartext MS Graph endpoint overrides", () => {
    expect(parseHostConfig({ ...msGraphEnv, MSGRAPH_BASE_URL: "not a url" }).ok).toBe(false);

    for (const field of ["MSGRAPH_BASE_URL", "MSGRAPH_TOKEN_URL"] as const) {
      const result = parseHostConfig({
        ...msGraphEnv,
        [field]: "http://graph.example.com/credential-transport",
      });
      expect(result.ok).toBe(false);
      if (!result.ok && result.error.kind === "config-invalid") {
        expect(result.error.message).toContain(field);
        expect(result.error.message).toContain("https://");
      }
    }
  });

  it("rejects embedded credentials in MS Graph endpoint overrides", () => {
    for (const field of ["MSGRAPH_BASE_URL", "MSGRAPH_TOKEN_URL"] as const) {
      const result = parseHostConfig({
        ...msGraphEnv,
        [field]: "https://user:password@graph.example.com/v1.0",
      });
      expect(result.ok).toBe(false);
      if (!result.ok && result.error.kind === "config-invalid") {
        expect(result.error.message).toContain(field);
        expect(result.error.message).toContain("embedded URL credentials");
      }
    }
  });

  it("rejects BOT_APP_ID without BOT_APP_PASSWORD (ADR-0060)", () => {
    const result = parseHostConfig({ ...validEnv, BOT_APP_ID: "00000000-0000-0000-0000-000000000000" });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.kind).toBe("config-invalid");
    if (result.error.kind !== "config-invalid") return;
    expect(result.error.message).toContain("BOT_APP_PASSWORD");
  });

  it("accepts BOT_APP_ID with BOT_APP_PASSWORD", () => {
    const result = parseHostConfig({ ...validEnv, BOT_APP_ID: "00000000-0000-0000-0000-000000000000", BOT_APP_PASSWORD: "bot-secret" });
    expect(result.ok).toBe(true);
  });

  it("reads TEAMS_WEBHOOK_TEAM canonically and rejects TEAMS_WEBHOOK_URL without it (#232)", () => {
    const withTeam = parseHostConfig({ ...validEnv, TEAMS_WEBHOOK_URL: "https://hook.example/x", TEAMS_WEBHOOK_TEAM: "Sales" });
    if (!withTeam.ok) throw new Error(JSON.stringify(withTeam.error));
    expect(withTeam.value.TEAMS_WEBHOOK_TEAM).toBe(markTeam("sales"));
    const refused = parseHostConfig({ ...validEnv, TEAMS_WEBHOOK_URL: "https://hook.example/x" });
    expect(refused.ok ? "" : hostErrorMessage(refused.error)).toContain("TEAMS_WEBHOOK_TEAM: Required when TEAMS_WEBHOOK_URL is set");
  });

  it("rejects an http BOT_TOKEN_URL (the app password is POSTed there)", () => {
    const result = parseHostConfig({ ...validEnv, BOT_TOKEN_URL: "http://login.example.com/token" });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.kind).toBe("config-invalid");
    if (result.error.kind !== "config-invalid") return;
    expect(result.error.message).toContain("BOT_TOKEN_URL");
  });

  it("coerces string numbers for MAX_GLOBAL_CONCURRENCY", () => {
    const result = parseHostConfig({ ...validEnv, MAX_GLOBAL_CONCURRENCY: "100" });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.MAX_GLOBAL_CONCURRENCY).toBe(100);
  });

  describe("FAN_CHILD_CONCURRENCY_MAX (FR-030..FR-032, FR-035)", () => {
    /** The env spelling fails startup with a `config-invalid` naming this setting (FR-032, AS-030). */
    const expectRejectedNamingSetting = (raw: string): void => {
      const result = parseHostConfig({ ...validEnv, FAN_CHILD_CONCURRENCY_MAX: raw });
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error.kind).toBe("config-invalid");
      if (result.error.kind !== "config-invalid") return;
      expect(result.error.message).toContain("FAN_CHILD_CONCURRENCY_MAX");
    };

    it("defaults to 8 when unset (AS-025, SC-011)", () => {
      const result = parseHostConfig(validEnv);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect<number>(result.value.FAN_CHILD_CONCURRENCY_MAX).toBe(8);
    });

    it("is a setting distinct from the run-level concurrency limits (FR-035)", () => {
      const result = parseHostConfig({
        ...validEnv,
        MAX_GLOBAL_CONCURRENCY: "3",
        DEFAULT_DAG_CONCURRENCY: "2",
      });
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      // Overriding the run-level limits leaves the per-fan ceiling at its own default.
      expect<number>(result.value.FAN_CHILD_CONCURRENCY_MAX).toBe(8);
      expect(result.value.MAX_GLOBAL_CONCURRENCY).toBe(3);
      expect(result.value.DEFAULT_DAG_CONCURRENCY).toBe(2);
    });

    it("accepts 1, which forces sequential fans (FR-031, SC-011)", () => {
      const result = parseHostConfig({ ...validEnv, FAN_CHILD_CONCURRENCY_MAX: "1" });
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect<number>(result.value.FAN_CHILD_CONCURRENCY_MAX).toBe(1);
    });

    it("coerces a numeric string from the environment (z.coerce)", () => {
      // Env vars arrive as strings, so an operator writes
      // FAN_CHILD_CONCURRENCY_MAX=4 and the parsed config carries the number.
      for (const [raw, value] of [["4", 4], ["16", 16]] as const) {
        const result = parseHostConfig({ ...validEnv, FAN_CHILD_CONCURRENCY_MAX: raw });
        expect(result.ok).toBe(true);
        if (!result.ok) return;
        expect<number>(result.value.FAN_CHILD_CONCURRENCY_MAX).toBe(value);
      }
    });

    // Each constraint is exercised distinctly: `0`/`-1`/`-3` are valid integers
    // below the `min(1)` floor, `1.5`/`2.5` are numbers above it that fail only
    // `int()`, `""` coerces to 0, and `"abc"` fails the number coercion outright.
    for (const bad of ["0", "-3", "-1", "1.5", "2.5", "abc", ""]) {
      it(`rejects ${JSON.stringify(bad)} at startup with an error naming the setting (FR-032, AS-030)`, () =>
        expectRejectedNamingSetting(bad));
    }

    it("property: accepts exactly the positive integers and preserves the value", async () => {
      await fc.assert(
        fc.property(fc.integer({ min: 1, max: 1_000_000 }), (n) => {
          const result = parseHostConfig({ ...validEnv, FAN_CHILD_CONCURRENCY_MAX: String(n) });
          return result.ok && result.value.FAN_CHILD_CONCURRENCY_MAX === n;
        }),
      );
    });

    it("property: rejects every non-positive integer, naming the setting", async () => {
      await fc.assert(
        fc.property(fc.integer({ min: -1_000_000, max: 0 }), (n) => {
          const result = parseHostConfig({ ...validEnv, FAN_CHILD_CONCURRENCY_MAX: String(n) });
          return (
            !result.ok &&
            result.error.kind === "config-invalid" &&
            result.error.message.includes("FAN_CHILD_CONCURRENCY_MAX")
          );
        }),
      );
    });

    it("property: rejects every non-integer, naming the setting", async () => {
      await fc.assert(
        fc.property(
          fc.double({ min: -1000, max: 1000, noNaN: true, noDefaultInfinity: true }).filter((x) => !Number.isInteger(x)),
          (x) => {
            const result = parseHostConfig({ ...validEnv, FAN_CHILD_CONCURRENCY_MAX: String(x) });
            return (
              !result.ok &&
              result.error.kind === "config-invalid" &&
              result.error.message.includes("FAN_CHILD_CONCURRENCY_MAX")
            );
          },
        ),
      );
    });

    // int()/min(1) boundary over coerced IEEE numbers: `1.0` and `1` are the
    // same number, so an operator who writes a decimal point still gets the
    // integer they meant — while `1.5`/`2.5` (tested above) are genuinely
    // fractional and fail boot.
    it("accepts integer-valued decimals as exactly that integer", () => {
      for (const [raw, value] of [["1.0", 1], ["8.0", 8], ["2.0", 2]] as const) {
        const result = parseHostConfig({ ...validEnv, FAN_CHILD_CONCURRENCY_MAX: raw });
        expect(result.ok).toBe(true);
        if (!result.ok) return;
        expect<number>(result.value.FAN_CHILD_CONCURRENCY_MAX).toBe(value);
      }
    });

    // Non-finite coercions must never become an unbounded cap: `1e999`
    // overflows to Infinity, which would silently mean "no ceiling". The number
    // coercion refuses non-finite input outright, so these fail boot — and
    // whichever check fires, the parse must fail AND name the setting
    // (FR-032, AS-030).
    for (const bad of ["Infinity", "-Infinity", "1e999", "-1e999"]) {
      it(`rejects the non-finite spelling ${JSON.stringify(bad)}, naming the setting`, () =>
        expectRejectedNamingSetting(bad));
    }

    // A string that is only ALMOST a number (thousands separator, trailing
    // units, embedded whitespace) coerces to NaN — it must fail boot loudly,
    // never partially coerce to its leading digits.
    for (const bad of ["8,000", "8abc", "1 2"]) {
      it(`rejects the almost-numeric spelling ${JSON.stringify(bad)}, naming the setting`, () =>
        expectRejectedNamingSetting(bad));
    }

    // "Not set" and "set to nothing" are different operator mistakes with
    // different outcomes: an absent entry takes the default (8); an empty
    // entry is a present-but-invalid value that fails boot (FR-032).
    it("treats an explicitly-undefined entry as unset (default 8) while an empty string stays invalid", () => {
      const absent = parseHostConfig({ ...validEnv, FAN_CHILD_CONCURRENCY_MAX: undefined });
      expect(absent.ok).toBe(true);
      if (!absent.ok) return;
      expect<number>(absent.value.FAN_CHILD_CONCURRENCY_MAX).toBe(8);
      expect(parseHostConfig({ ...validEnv, FAN_CHILD_CONCURRENCY_MAX: "" }).ok).toBe(false);
    });

    // Deliberately NO upper bound (unlike PORT's 65535): the cap bounds fan
    // width, which is itself bounded by the map's width, so a huge operator
    // cap is harmless. Pin that no artificial ceiling creeps in and that
    // safe-integer precision survives the string→number→config round trip.
    it("accepts large positive integers without an upper bound, preserving safe-integer precision", () => {
      for (const [raw, value] of [
        [String(2 ** 20), 2 ** 20],
        [String(Number.MAX_SAFE_INTEGER), Number.MAX_SAFE_INTEGER],
      ] as const) {
        const result = parseHostConfig({ ...validEnv, FAN_CHILD_CONCURRENCY_MAX: raw });
        expect(result.ok).toBe(true);
        if (!result.ok) return;
        expect<number>(result.value.FAN_CHILD_CONCURRENCY_MAX).toBe(value);
      }
    });

    it("property: every integer in [2^31, MAX_SAFE_INTEGER] is accepted and preserved exactly", async () => {
      await fc.assert(
        fc.property(fc.integer({ min: 2 ** 31, max: Number.MAX_SAFE_INTEGER }), (n) => {
          const result = parseHostConfig({ ...validEnv, FAN_CHILD_CONCURRENCY_MAX: String(n) });
          return result.ok && result.value.FAN_CHILD_CONCURRENCY_MAX === n;
        }),
      );
    });

    // The coercion contract: the parsed value is a function of the number the
    // operator meant, not of the spelling they used. Every conventional env
    // spelling of the same positive integer — leading zeros, explicit sign,
    // surrounding whitespace, integer-valued decimal — parses to that integer.
    it("property: the parsed value is a function of the coerced number, not the operator's spelling", async () => {
      await fc.assert(
        fc.property(fc.integer({ min: 1, max: 1_000_000 }), (n) => {
          for (const raw of [String(n), `0${n}`, `+${n}`, ` ${n} `, `${n}.0`]) {
            const result = parseHostConfig({ ...validEnv, FAN_CHILD_CONCURRENCY_MAX: raw });
            if (!(result.ok && result.value.FAN_CHILD_CONCURRENCY_MAX === n)) return false;
          }
          return true;
        }),
      );
    });

    // ── The host default and the framework fallback are the same constant ─────
    // AD-7: when no cap is plumbed into a run, the framework falls back to its
    // own DEFAULT_FAN_CONCURRENCY_CAP; T7's plumbing passes this config value
    // instead. Both defaults are spec-locked to the same 8 (AS-025): if either
    // side drifts, an unset operator env would silently disagree with the
    // framework fallback. The equality is pinned here, across the package
    // boundary.
    // Parse, don't validate: the config parse is the cap's only host mint site,
    // so both run paths receive the brand and never re-mint a plain number.
    it("parses to the framework's branded FanConcurrencyCap (compile-checked by the annotation)", () => {
      const result = parseHostConfig({ ...validEnv, FAN_CHILD_CONCURRENCY_MAX: "3" });
      if (!result.ok) throw new Error(`expected a valid config: ${JSON.stringify(result.error)}`);
      const cap: FanConcurrencyCap = result.value.FAN_CHILD_CONCURRENCY_MAX;
      expect(cap).toBe(fanConcurrencyCap(3));
    });

    it("host default equals the framework's fallback DEFAULT_FAN_CONCURRENCY_CAP (AS-025)", () => {
      expect<number>(DEFAULT_FAN_CONCURRENCY_CAP).toBe(8);
      const result = parseHostConfig(validEnv);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.value.FAN_CHILD_CONCURRENCY_MAX).toBe(DEFAULT_FAN_CONCURRENCY_CAP);
    });

    // FR-035 in BOTH directions: the three concurrency settings are mutually
    // independent — no cross-field coupling clamps one to another. The
    // distinctness test above leaves the fan cap at its default, above the
    // run-level limits; here it sits explicitly BELOW them, and above
    // run-level limits of 1.
    it("composes independently with the run-level limits in both directions (FR-035)", () => {
      const below = parseHostConfig({
        ...validEnv,
        FAN_CHILD_CONCURRENCY_MAX: "2",
        MAX_GLOBAL_CONCURRENCY: "50",
        DEFAULT_DAG_CONCURRENCY: "10",
      });
      expect(below.ok).toBe(true);
      if (!below.ok) return;
      expect<number>(below.value.FAN_CHILD_CONCURRENCY_MAX).toBe(2);
      expect(below.value.MAX_GLOBAL_CONCURRENCY).toBe(50);
      expect(below.value.DEFAULT_DAG_CONCURRENCY).toBe(10);

      const above = parseHostConfig({
        ...validEnv,
        FAN_CHILD_CONCURRENCY_MAX: "3",
        MAX_GLOBAL_CONCURRENCY: "1",
        DEFAULT_DAG_CONCURRENCY: "1",
      });
      expect(above.ok).toBe(true);
      if (!above.ok) return;
      expect<number>(above.value.FAN_CHILD_CONCURRENCY_MAX).toBe(3);
      expect(above.value.MAX_GLOBAL_CONCURRENCY).toBe(1);
      expect(above.value.DEFAULT_DAG_CONCURRENCY).toBe(1);
    });

    // FR-032/FR-035 at the error layer: when BOTH limits are invalid, the
    // aggregated startup failure names each offending setting independently —
    // the fan cap's failure must not be swallowed by, or misreported as, the
    // run-level limit's failure.
    it("names both settings independently when both are invalid at startup (FR-032, FR-035)", () => {
      const result = parseHostConfig({
        ...validEnv,
        MAX_GLOBAL_CONCURRENCY: "0",
        FAN_CHILD_CONCURRENCY_MAX: "0",
      });
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error.kind).toBe("config-invalid");
      if (result.error.kind !== "config-invalid") return;
      expect(result.error.message).toContain("MAX_GLOBAL_CONCURRENCY");
      expect(result.error.message).toContain("FAN_CHILD_CONCURRENCY_MAX");
    });

    // The coercion is `Number()`, not a decimal-integer grammar: radix- and
    // exponent-prefixed spellings of a positive integer coerce to exactly that
    // integer, so an operator who writes 0x8 or 1e1 gets that cap. Pinning the
    // behaviour (rather than leaving it an accident) makes any future
    // tightening of the accepted grammar a deliberate, test-visible decision.
    it("accepts radix and exponent spellings as exactly the integer they coerce to", () => {
      for (const [raw, value] of [
        ["0x8", 8],
        ["0b1000", 8],
        ["0o10", 8],
        ["1e1", 10],
        ["4e0", 4],
      ] as const) {
        const result = parseHostConfig({ ...validEnv, FAN_CHILD_CONCURRENCY_MAX: raw });
        expect(result.ok).toBe(true);
        if (!result.ok) return;
        expect<number>(result.value.FAN_CHILD_CONCURRENCY_MAX).toBe(value);
      }
    });

    // Edge spellings with distinct failure modes, each of which must fail boot
    // naming the setting (FR-032, AS-030): NaN coercions (the literal "NaN"/
    // "nan" — e.g. an unset shell variable echoed into the env — and the JS
    // numeric-separator typo "1_000"), an embedded space ("0 4"), negative
    // zero and whitespace-only (both coerce to an integer below the min), and
    // a sub-1 exponent (coerces to a fraction).
    for (const bad of ["NaN", "nan", "1_000", "0 4", "-0", " ", "1e-3"]) {
      it(`rejects the edge spelling ${JSON.stringify(bad)}, naming the setting (FR-032, AS-030)`, () =>
        expectRejectedNamingSetting(bad));
    }

    // `.int()` in zod v4 is Number.isSafeInteger, so the accepted set has a
    // REAL ceiling at Number.MAX_SAFE_INTEGER: a value whose coercion exceeds
    // 2^53−1 fails boot ("Too big") instead of silently rounding to a
    // neighbouring integer (e.g. "9007199254740993" coerces to 2^53). Every
    // safe positive integer is still accepted — no artificial bound — but the
    // IEEE precision ceiling must fail loudly, never round.
    for (const [raw, coerced] of [
      ["9007199254740993", 9007199254740992],
      ["1e30", 1e30],
      ["0xFFFFFFFFFFFFFFFF", 18446744073709552000],
    ] as const) {
      it(`rejects ${raw}, whose Number() coercion ${coerced} exceeds MAX_SAFE_INTEGER (safe-integer ceiling)`, () =>
        expectRejectedNamingSetting(raw));
    }

    // The exact contract, stated as a property over ARBITRARY env strings:
    // the schema accepts a spelling iff Number() coerces it to a positive
    // SAFE integer (zod v4 `.int()` = Number.isSafeInteger, plus min(1)), and
    // the parsed value is exactly that coerced number. Every rejection is
    // `config-invalid` and names the setting. Any drift — an artificial
    // ceiling, a decimal-only grammar, silent rounding of unsafe integers, a
    // rejection that loses the setting name — fails this property.
    it("property: accepts exactly the strings whose Number() coercion is a positive safe integer", async () => {
      await fc.assert(
        fc.property(fc.string(), (raw) => {
          const coerced = Number(raw);
          const expected = Number.isSafeInteger(coerced) && coerced >= 1;
          const result = parseHostConfig({ ...validEnv, FAN_CHILD_CONCURRENCY_MAX: raw });
          if (result.ok !== expected) return false;
          if (!result.ok) {
            return (
              result.error.kind === "config-invalid" &&
              result.error.message.includes("FAN_CHILD_CONCURRENCY_MAX")
            );
          }
          return result.value.FAN_CHILD_CONCURRENCY_MAX === coerced;
        }),
      );
    });
  });

  it("accepts optional LLM provider override", () => {
    const result = parseHostConfig({ ...validEnv, LLM_PROVIDER: "openai", OPENAI_API_KEY: "sk-test" });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.LLM_PROVIDER).toBe("openai");
  });

  it("requires an Azure model SKU separately from its routing deployment", () => {
    const azure = {
      ...validEnv,
      LLM_PROVIDER: "azure",
      AZURE_OPENAI_ENDPOINT: "https://myoai.openai.azure.com",
      AZURE_OPENAI_API_KEY: "key",
      AZURE_OPENAI_DEPLOYMENT: "team-chat-production",
    };
    const missingModel = parseHostConfig(azure);
    expect(missingModel.ok).toBe(false);
    if (!missingModel.ok && missingModel.error.kind === "config-invalid") {
      expect(missingModel.error.message).toContain("AZURE_OPENAI_MODEL");
    }

    const complete = parseHostConfig({ ...azure, AZURE_OPENAI_MODEL: "gpt-4o-mini" });
    expect(complete.ok).toBe(true);
    if (complete.ok) {
      expect(complete.value.AZURE_OPENAI_DEPLOYMENT).toBe("team-chat-production");
      expect(complete.value.AZURE_OPENAI_MODEL).toBe("gpt-4o-mini");
    }
  });

  it("rejects invalid LLM provider value", () => {
    const result = parseHostConfig({ ...validEnv, LLM_PROVIDER: "gemini" });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.kind).toBe("config-invalid");
  });

  it("accepts all optional fields", () => {
    const result = parseHostConfig({
      ...validEnv,
      DAGS_LOCAL_PATH: "/tmp/dags",
      ANTHROPIC_API_KEY: "sk-ant-xxx",
      OPENAI_API_KEY: "sk-xxx",
      AZURE_OPENAI_ENDPOINT: "https://myoai.openai.azure.com",
      AZURE_OPENAI_API_KEY: "key",
      AZURE_OPENAI_DEPLOYMENT: "team-chat-production",
      AZURE_OPENAI_MODEL: "gpt-4o-mini",
      MLFLOW_TRACKING_URI: "http://localhost:5000",
      MLFLOW_EXPERIMENT_ID: "123",
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.DAGS_LOCAL_PATH).toBe("/tmp/dags");
    expect(result.value.ANTHROPIC_API_KEY).toBe("sk-ant-xxx");
  });

  // ── AGENT_CLIENT_SCOPES validation (review suggestion #7) ──────────────────
  it("parses a valid AGENT_CLIENT_SCOPES policy into a clientId → scopes map", () => {
    const result = parseHostConfig({
      ...validEnv,
      AGENT_CLIENT_SCOPES: JSON.stringify({ "fugue-agent-mail": ["msgraph:mail.send"], "fugue-agent-sites": ["msgraph:sites.read", "dynamics:read"] }),
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect<unknown>(result.value.AGENT_CLIENT_SCOPES[MAIL_AGENT]).toEqual(["msgraph:mail.send"]);
  });

  it("freezes the parsed AGENT_CLIENT_SCOPES policy and every client's scope list, as ENTRA_AGENT_IDENTITIES is", () => {
    const result = parseHostConfig({
      ...validEnv,
      AGENT_CLIENT_SCOPES: JSON.stringify({ "fugue-agent-mail": ["msgraph:mail.send"], "fugue-agent-sites": ["msgraph:sites.read", "dynamics:read"] }),
    });
    if (!result.ok) throw new Error("expected AGENT_CLIENT_SCOPES to parse");
    const scopes = result.value.AGENT_CLIENT_SCOPES;
    expect(Object.isFrozen(scopes)).toBe(true);
    for (const names of Object.values(scopes)) expect(Object.isFrozen(names)).toBe(true);
  });

  it("REJECTS at boot an AGENT_CLIENT_SCOPES entry keyed by an empty client id, naming the key parseAgentClientId refused", () => {
    const result = parseHostConfig({
      ...validEnv,
      AGENT_CLIENT_SCOPES: JSON.stringify({ "fugue-agent-mail": ["msgraph:mail.send"], "": ["msgraph:sites.read"] }),
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toEqual({
      kind: "config-invalid",
      message: 'AGENT_CLIENT_SCOPES: AGENT_CLIENT_SCOPES must key each entry by an agent client id (not: "")',
    });
  });

  it("REJECTS at boot an empty AGENT_CLIENT_SCOPES key and a malformed scope name together, one issue each", () => {
    const result = parseHostConfig({
      ...validEnv,
      AGENT_CLIENT_SCOPES: JSON.stringify({ "": ["msgraph:sites.read"], "fugue-agent-mail": ["mail.send"] }),
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toEqual({
      kind: "config-invalid",
      message: [
        'AGENT_CLIENT_SCOPES: AGENT_CLIENT_SCOPES must key each entry by an agent client id (not: "")',
        'AGENT_CLIENT_SCOPES: AGENT_CLIENT_SCOPES contains malformed scope name(s): fugue-agent-mail → "mail.send" (expected "<provider>:<operation>", e.g. "msgraph:mail.send")',
      ].join("; "),
    });
  });

  it("parses AGENT_CLIENT_SCOPES into each client's assigned set: a repeated scope is held once, in first-listed order", () => {
    const result = parseHostConfig({
      ...validEnv,
      AGENT_CLIENT_SCOPES: JSON.stringify({
        "fugue-agent-mail": ["msgraph:mail.send", "crm:contacts.read", "msgraph:mail.send", "crm:contacts.read"],
        "fugue-agent-sites": ["msgraph:sites.read", "msgraph:sites.read"],
      }),
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect<unknown>(result.value.AGENT_CLIENT_SCOPES).toEqual({
      "fugue-agent-mail": ["msgraph:mail.send", "crm:contacts.read"],
      "fugue-agent-sites": ["msgraph:sites.read"],
    });
  });

  it("defaults AGENT_CLIENT_SCOPES to {} when unset", () => {
    const result = parseHostConfig(validEnv);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.AGENT_CLIENT_SCOPES).toEqual({});
  });

  // ── AGENT_CLIENT_MAP validation (FR-040) ───────────────────────────────────
  it("parses a valid AGENT_CLIENT_MAP into a dagId → real-client map (FR-040)", () => {
    const result = parseHostConfig({
      ...validEnv,
      AGENT_CLIENT_MAP: JSON.stringify({ "lead-desk": "fugue-agent-mail", "crm-sync": "fugue-agent-crm" }),
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.AGENT_CLIENT_MAP["lead-desk"]).toBe("fugue-agent-mail");
    expect(result.value.AGENT_CLIENT_MAP["crm-sync"]).toBe("fugue-agent-crm");
  });

  it("defaults AGENT_CLIENT_MAP to {} when unset (every DAG fails closed until mapped)", () => {
    const result = parseHostConfig(validEnv);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.AGENT_CLIENT_MAP).toEqual({});
  });

  it("REJECTS at boot a non-JSON AGENT_CLIENT_MAP", () => {
    const result = parseHostConfig({ ...validEnv, AGENT_CLIENT_MAP: "{not json" });
    expect(result.ok).toBe(false);
  });

  it("REJECTS at boot an AGENT_CLIENT_MAP whose value is not a non-empty string", () => {
    const result = parseHostConfig({ ...validEnv, AGENT_CLIENT_MAP: JSON.stringify({ "lead-desk": "" }) });
    expect(result.ok).toBe(false);
  });

  // ── HITL_APPROVER_TEAMS validation (FR-041) ────────────────────────────────
  it("parses a valid HITL_APPROVER_TEAMS into an aadObjectId → teams map (FR-041)", () => {
    const result = parseHostConfig({
      ...validEnv,
      HITL_APPROVER_TEAMS: JSON.stringify({ "aad-alice": ["sales", "ops"], "aad-bob": ["marketing"] }),
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.HITL_APPROVER_TEAMS["aad-alice"]).toEqual(["sales", "ops"]);
  });

  it("defaults HITL_APPROVER_TEAMS to {} when unset (every Teams click fails closed)", () => {
    const result = parseHostConfig(validEnv);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.HITL_APPROVER_TEAMS).toEqual({});
  });

  it("REJECTS at boot a malformed HITL_APPROVER_TEAMS (not aadObjectId → string[])", () => {
    const result = parseHostConfig({ ...validEnv, HITL_APPROVER_TEAMS: JSON.stringify({ "aad-alice": "sales" }) });
    expect(result.ok).toBe(false);
  });

  // ── Reviews in Telegram (ADR-0138) ─────────────────────────────────────────

  const TELEGRAM_ENV = { HITL_TELEGRAM_BOT_TOKEN: "123:AAsecret", HITL_TELEGRAM_CHATS: '{"Sales": -100123}', HITL_TELEGRAM_APPROVERS: '{"7": ["Sales"]}' };

  it("reads the Telegram settings, teams in canonical form", () => {
    const set = parseHostConfig({ ...validEnv, ...TELEGRAM_ENV });
    if (!set.ok) throw new Error(JSON.stringify(set.error));
    expect<unknown>([...(set.value.HITL_TELEGRAM_CHATS ?? [])]).toEqual([["sales", -100123]]);
    expect<unknown>([...(set.value.HITL_TELEGRAM_APPROVERS ?? [])]).toEqual([[7, ["sales"]]]);
  });

  it.each([
    ["a token that is none", { HITL_TELEGRAM_BOT_TOKEN: "AAsecret" }, "HITL_TELEGRAM_BOT_TOKEN: must be the token BotFather gave"],
    ["a chat id as text", { HITL_TELEGRAM_CHATS: '{"sales": "42"}' }, "HITL_TELEGRAM_CHATS: HITL_TELEGRAM_CHATS must be a JSON object of team id → numeric chat id"],
    ["no approvers", { HITL_TELEGRAM_APPROVERS: undefined }, "HITL_TELEGRAM_APPROVERS: Required for reviews in Telegram"],
    ["a Teams webhook too", { TEAMS_WEBHOOK_URL: "https://hook.example/x", TEAMS_WEBHOOK_TEAM: "sales" }, "HITL_TELEGRAM_BOT_TOKEN: Must not be set together with BOT_APP_ID or TEAMS_WEBHOOK_URL"],
    ["a tenant's worker", { TENANT_ID: "acme", FUGUE_SECRETS_REF: "x" }, "HITL_TELEGRAM_BOT_TOKEN: reviews in Telegram work on a single-tenant host only"],
  ])("REJECTS at boot Telegram settings with %s, never echoing the token", (_case, env, message) => {
    const refused = parseHostConfig({ ...validEnv, ...TELEGRAM_ENV, ...env });
    expect(refused.ok ? "" : hostErrorMessage(refused.error)).toContain(message);
    expect(JSON.stringify(refused)).not.toContain("AAsecret");
  });

  // ── Reviews shown by another app (ADR-0142) ────────────────────────────────

  it("HITL_REVIEWS_VIA_API is off unless set", () => {
    const parsed = [{}, { HITL_REVIEWS_VIA_API: "true" }].map((env) => parseHostConfig({ ...validEnv, ...env }));
    expect(parsed.map((config) => config.ok && config.value.HITL_REVIEWS_VIA_API)).toEqual([false, true]);
  });

  it.each([
    ["a Teams bot", { BOT_APP_ID: "aaaaaaaa-0000-4000-8000-00000000000b", BOT_APP_PASSWORD: "pw" }],
    ["a Teams webhook", { TEAMS_WEBHOOK_URL: "https://hook.example/x", TEAMS_WEBHOOK_TEAM: "sales" }],
    ["Telegram", TELEGRAM_ENV],
  ])("REJECTS at boot HITL_REVIEWS_VIA_API beside %s, which is accepted without it", (_case, env) => {
    const refused = parseHostConfig({ ...validEnv, ...env, HITL_REVIEWS_VIA_API: "true" });
    expect(refused.ok ? "" : hostErrorMessage(refused.error)).toContain("HITL_REVIEWS_VIA_API: Must not be set together with");
    expect(parseHostConfig({ ...validEnv, ...env, HITL_REVIEWS_VIA_API: "false" }).ok).toBe(true);
  });

  // ── HITL_APPROVER_GROUPS validation (ADR-0128) ─────────────────────────────
  const APPROVER_GROUP = "aaaaaaaa-0000-4000-8000-00000000000a";

  const TENANT_TOKEN_URL = "https://login.microsoftonline.com/3f2504e0-4f89-41d3-9a0c-0305e82c3301/oauth2/v2.0/token";

  it("takes the Teams approvers from HITL_APPROVER_GROUPS when set, else from the list", () => {
    const set = parseHostConfig({ ...validEnv, BOT_TOKEN_URL: TENANT_TOKEN_URL, HITL_APPROVER_GROUPS: JSON.stringify({ [APPROVER_GROUP]: ["Sales", "ops"] }) });
    const unset = parseHostConfig(validEnv);
    if (!set.ok || !unset.ok) throw new Error("expected both to parse");
    if (set.value.approvers.kind !== "groups") throw new Error("expected groups");
    expect(String(set.value.approvers.tokenUrl)).toBe(TENANT_TOKEN_URL);
    expect(Object.fromEntries(set.value.approvers.groups)).toEqual({ [APPROVER_GROUP]: [markTeam("sales"), markTeam("ops")] });
    expect(unset.value.approvers).toEqual({ kind: "list", teams: {} });
  });

  it.each([
    ["a BOT_TOKEN_URL with no scheme, beside groups", { HITL_APPROVER_GROUPS: JSON.stringify({ [APPROVER_GROUP]: ["sales"] }), BOT_TOKEN_URL: "login.microsoftonline.com/x/oauth2/v2.0/token" }, "BOT_TOKEN_URL: "],
    ["a page address with no scheme", { REVIEW_PAGE_CLIENT_ID: "page", REALM_JWT_ISSUER: "https://kc.example/realms/r", HITL_APPROVAL_BASE_URL: "fugue.example" }, "HITL_APPROVAL_BASE_URL: "],
  ])("REFUSES %s by name instead of throwing", (_case, env, named) => {
    const result = parseHostConfig({ ...validEnv, ...env });
    expect(result.ok ? undefined : result.error).toMatchObject({ kind: "config-invalid", message: expect.stringContaining(named) });
  });

  it.each([
    ["blank", "", "HITL_APPROVER_GROUPS: HITL_APPROVER_GROUPS must be valid JSON"],
    ["a team that is no list", JSON.stringify({ [APPROVER_GROUP]: "sales" }), "HITL_APPROVER_GROUPS: HITL_APPROVER_GROUPS must be a JSON object of Entra group id → string[] (team ids)"],
    ["a group's name", JSON.stringify({ approvers: ["sales"] }), "HITL_APPROVER_GROUPS: 'approvers' is not an Entra group's object id (a GUID)"],
  ])("REJECTS at boot a HITL_APPROVER_GROUPS that is %s", (_case, raw, message) => {
    expect(parseHostConfig({ ...validEnv, HITL_APPROVER_GROUPS: raw })).toEqual({ ok: false, error: { kind: "config-invalid", message } });
  });

  it("REJECTS at boot groups beside the list", () => {
    const result = parseHostConfig({
      ...validEnv,
      BOT_TOKEN_URL: TENANT_TOKEN_URL,
      HITL_APPROVER_GROUPS: JSON.stringify({ [APPROVER_GROUP]: ["sales"] }),
      HITL_APPROVER_TEAMS: JSON.stringify({ "aad-alice": ["sales"] }),
    });
    expect(result.ok ? undefined : result.error).toMatchObject({ message: expect.stringContaining("HITL_APPROVER_GROUPS: Must not be set together") });
  });

  // ── HITL_TEAM_CHANNELS validation (FR-041, confidentiality routing) ─────────
  it("parses a valid HITL_TEAM_CHANNELS into an aadGroupId → fugue team map (FR-041)", () => {
    const result = parseHostConfig({
      ...validEnv,
      HITL_TEAM_CHANNELS: JSON.stringify({ "grp-sales": "sales", "grp-mkt": "marketing" }),
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.HITL_TEAM_CHANNELS["grp-sales"]).toBe("sales");
    expect(result.value.HITL_TEAM_CHANNELS["grp-mkt"]).toBe("marketing");
  });

  it("defaults HITL_TEAM_CHANNELS to {} when unset (every team falls back to the default channel)", () => {
    const result = parseHostConfig(validEnv);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.HITL_TEAM_CHANNELS).toEqual({});
  });

  it("REJECTS at boot a non-object HITL_TEAM_CHANNELS (aadGroupId → non-string)", () => {
    const result = parseHostConfig({ ...validEnv, HITL_TEAM_CHANNELS: JSON.stringify({ "grp-sales": ["sales"] }) });
    expect(result.ok).toBe(false);
  });

  it("REJECTS at boot a HITL_TEAM_CHANNELS mapping to an empty team id", () => {
    const result = parseHostConfig({ ...validEnv, HITL_TEAM_CHANNELS: JSON.stringify({ "grp-sales": "" }) });
    expect(result.ok).toBe(false);
  });

  it("REJECTS invalid HITL_TEAM_CHANNELS JSON at boot", () => {
    const result = parseHostConfig({ ...validEnv, HITL_TEAM_CHANNELS: "{not json" });
    expect(result.ok).toBe(false);
  });

  // ── DYNAMICS_ORG_HOST parse/default (FR-042) ────────────────────────────────
  it("parses DYNAMICS_ORG_HOST when set (per-org Dataverse host)", () => {
    const result = parseHostConfig({ ...validEnv, DYNAMICS_ORG_HOST: "org.crm4.dynamics.com" });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect<string | undefined>(result.value.DYNAMICS_ORG_HOST).toBe("org.crm4.dynamics.com");
  });

  it("leaves DYNAMICS_ORG_HOST undefined when unset (dynamics:read fails closed at the broker)", () => {
    const result = parseHostConfig(validEnv);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.DYNAMICS_ORG_HOST).toBeUndefined();
  });

  // ── Oracle `oracle` capability gating (FR-033 / FR-040 / FR-041) ────────────
  it("leaves the oracle capability unconfigured by default — all ORACLE_* fields absent is valid (FR-033 zero regression)", () => {
    const result = parseHostConfig(validEnv);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.ORACLE_CONNECT_STRING).toBeUndefined();
    expect(result.value.ORACLE_USER).toBeUndefined();
    expect(result.value.ORACLE_PASSWORD).toBeUndefined();
    expect(result.value.ORACLE_POOL_MIN).toBeUndefined();
    expect(result.value.ORACLE_POOL_MAX).toBeUndefined();
  });

  it("accepts ORACLE_CONNECT_STRING with ORACLE_USER + ORACLE_PASSWORD (capability wires)", () => {
    const result = parseHostConfig({
      ...validEnv,
      ORACLE_CONNECT_STRING: "dbhost:1521/PRICING",
      ORACLE_USER: "pricing_app",
      ORACLE_PASSWORD: "s3cr3t",
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.ORACLE_CONNECT_STRING).toBe("dbhost:1521/PRICING");
    expect(result.value.ORACLE_USER).toBe("pricing_app");
    expect(result.value.ORACLE_PASSWORD).toBe("s3cr3t");
  });

  it("coerces ORACLE_POOL_MIN / ORACLE_POOL_MAX to ints when set", () => {
    const result = parseHostConfig({
      ...validEnv,
      ORACLE_CONNECT_STRING: "dbhost:1521/PRICING",
      ORACLE_USER: "pricing_app",
      ORACLE_PASSWORD: "s3cr3t",
      ORACLE_POOL_MIN: "1",
      ORACLE_POOL_MAX: "8",
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.ORACLE_POOL_MIN).toBe(1);
    expect(result.value.ORACLE_POOL_MAX).toBe(8);
  });

  it("rejects ORACLE_CONNECT_STRING set without ORACLE_USER (FR-040)", () => {
    const result = parseHostConfig({
      ...validEnv,
      ORACLE_CONNECT_STRING: "dbhost:1521/PRICING",
      ORACLE_PASSWORD: "s3cr3t",
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.kind).toBe("config-invalid");
    if (result.error.kind !== "config-invalid") return;
    expect(result.error.message).toContain("ORACLE_USER");
  });

  it("rejects ORACLE_CONNECT_STRING set without ORACLE_PASSWORD (FR-040)", () => {
    const result = parseHostConfig({
      ...validEnv,
      ORACLE_CONNECT_STRING: "dbhost:1521/PRICING",
      ORACLE_USER: "pricing_app",
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.kind).toBe("config-invalid");
    if (result.error.kind !== "config-invalid") return;
    expect(result.error.message).toContain("ORACLE_PASSWORD");
  });

  it("rejects ORACLE_CONNECT_STRING set with NEITHER user NOR password (both gated)", () => {
    const result = parseHostConfig({
      ...validEnv,
      ORACLE_CONNECT_STRING: "dbhost:1521/PRICING",
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.kind).toBe("config-invalid");
    if (result.error.kind !== "config-invalid") return;
    expect(result.error.message).toContain("ORACLE_USER");
    expect(result.error.message).toContain("ORACLE_PASSWORD");
  });

  it("does NOT leak ORACLE_PASSWORD in the validation error message (FR-041)", () => {
    // Genuine non-leak proof: the sentinel password is PRESENT in the input AND
    // the config goes through the error path (ORACLE_USER omitted while
    // ORACLE_CONNECT_STRING is set, plus a sibling failure on PORT) so the
    // aggregated message is actually generated. The assertion then proves the
    // secret value never appears in that message — unlike the old test, whose
    // "super-secret-value" literal was never in the input and so passed vacuously.
    const sentinel = "s3ntinel-PW-do-not-log";
    const result = parseHostConfig({
      ...validEnv,
      ORACLE_CONNECT_STRING: "dbhost:1521/PRICING",
      ORACLE_PASSWORD: sentinel,
      // ORACLE_USER omitted on purpose → triggers the gated error path.
      // A sibling failure broadens the aggregated message that must stay clean.
      PORT: "0",
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.kind).toBe("config-invalid");
    if (result.error.kind !== "config-invalid") return;
    // The error path WAS exercised (it named the missing user)…
    expect(result.error.message).toContain("ORACLE_USER");
    // …and still the sentinel secret value never surfaced.
    expect(result.error.message).not.toContain(sentinel);
  });

  // ── ORACLE_POOL_MIN ≤ ORACLE_POOL_MAX cross-field check (FR-041) ─────────────
  const oracleEnv = {
    ORACLE_CONNECT_STRING: "dbhost:1521/PRICING",
    ORACLE_USER: "pricing_app",
    ORACLE_PASSWORD: "s3cr3t",
  };

  it("rejects ORACLE_POOL_MIN greater than ORACLE_POOL_MAX (min=10, max=4)", () => {
    const result = parseHostConfig({
      ...validEnv,
      ...oracleEnv,
      ORACLE_POOL_MIN: "10",
      ORACLE_POOL_MAX: "4",
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.kind).toBe("config-invalid");
    if (result.error.kind !== "config-invalid") return;
    expect(result.error.message).toContain("ORACLE_POOL_MIN");
    expect(result.error.message).toContain("ORACLE_POOL_MAX");
  });

  it("accepts ORACLE_POOL_MIN ≤ ORACLE_POOL_MAX (min=2, max=8)", () => {
    const result = parseHostConfig({
      ...validEnv,
      ...oracleEnv,
      ORACLE_POOL_MIN: "2",
      ORACLE_POOL_MAX: "8",
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.ORACLE_POOL_MIN).toBe(2);
    expect(result.value.ORACLE_POOL_MAX).toBe(8);
  });

  it("accepts ORACLE_POOL_MIN of 0 (the min(0)/min(1) asymmetry)", () => {
    const result = parseHostConfig({
      ...validEnv,
      ...oracleEnv,
      ORACLE_POOL_MIN: "0",
      ORACLE_POOL_MAX: "4",
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.ORACLE_POOL_MIN).toBe(0);
  });

  it("rejects ORACLE_POOL_MAX of 0 (below min 1)", () => {
    const result = parseHostConfig({
      ...validEnv,
      ...oracleEnv,
      ORACLE_POOL_MAX: "0",
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.kind).toBe("config-invalid");
    if (result.error.kind !== "config-invalid") return;
    expect(result.error.message).toContain("ORACLE_POOL_MAX");
  });

  it("rejects negative ORACLE_POOL_MIN (below min 0)", () => {
    const result = parseHostConfig({
      ...validEnv,
      ...oracleEnv,
      ORACLE_POOL_MIN: "-1",
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.kind).toBe("config-invalid");
    if (result.error.kind !== "config-invalid") return;
    expect(result.error.message).toContain("ORACLE_POOL_MIN");
  });

  it("rejects fractional ORACLE_POOL_MAX (must be an integer)", () => {
    const result = parseHostConfig({
      ...validEnv,
      ...oracleEnv,
      ORACLE_POOL_MAX: "2.5",
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.kind).toBe("config-invalid");
    if (result.error.kind !== "config-invalid") return;
    expect(result.error.message).toContain("ORACLE_POOL_MAX");
  });

  it.each([
    ["no colon", "mail.send"],
    ["an empty provider", ":mail.send"],
    ["an empty operation", "msgraph:"],
    ["an uppercase provider", "MsGraph:mail.send"],
    ["whitespace in the operation", "msgraph:mail send"],
    ["a second colon", "msgraph:mail:send"],
    ["an operation starting with a dot", "msgraph:.send"],
    ["the empty string", ""],
  ])("REJECTS at boot an AGENT_CLIENT_SCOPES name with %s (%j): not <provider>:<operation>", (_why, scope) => {
    const result = parseHostConfig({
      ...validEnv,
      AGENT_CLIENT_SCOPES: JSON.stringify({ "fugue-agent-mail": ["crm:contacts.read", scope] }),
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.kind).toBe("config-invalid");
    expect(hostErrorMessage(result.error)).toContain("AGENT_CLIENT_SCOPES");
    expect(hostErrorMessage(result.error)).toContain("malformed scope name");
    expect(hostErrorMessage(result.error)).toContain(`fugue-agent-mail → ${JSON.stringify(scope)}`);
    // Only the offender is named, never a well-formed neighbour.
    expect(hostErrorMessage(result.error)).not.toContain('"crm:contacts.read"');
  });

  it("names every malformed AGENT_CLIENT_SCOPES name across agents, not the first", () => {
    const result = parseHostConfig({
      ...validEnv,
      AGENT_CLIENT_SCOPES: JSON.stringify({ "agent-a": ["mail.send"], "agent-b": ["crm:contacts.read", "CRM:x"] }),
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(hostErrorMessage(result.error)).toContain('agent-a → "mail.send"');
    expect(hostErrorMessage(result.error)).toContain('agent-b → "CRM:x"');
    expect(hostErrorMessage(result.error)).not.toContain('"crm:contacts.read"');
  });

  it("ACCEPTS well-formed AGENT_CLIENT_SCOPES names the code catalog lacks: the boot catalog, not config, decides membership", () => {
    // A typo'd provider is well-formed; the run-authority wiring names it at boot against the loaded catalog.
    const assigned = {
      "fugue-agent-mail": ["msgraph:mail.send", "msgraph:calendar.read", "msgrpah:mail.send"],
      "fugue-agent-crm": ["crm:contacts.read", "dynamics:Account_read-2"],
      "fugue-agent-idle": [],
    };
    const result = parseHostConfig({ ...validEnv, AGENT_CLIENT_SCOPES: JSON.stringify(assigned) });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.AGENT_CLIENT_SCOPES).toEqual(assigned);
  });

  it("REJECTS malformed AGENT_CLIENT_SCOPES JSON", () => {
    const result = parseHostConfig({ ...validEnv, AGENT_CLIENT_SCOPES: "{not json" });
    expect(result.ok).toBe(false);
  });

  it("parses global TTL defaults (FR-040)", () => {
    const result = parseHostConfig({
      ...validEnv,
      DEFAULT_CACHE_TTL_MS: "600000",
      DEFAULT_CHECKPOINT_TTL_MS: "172800000",
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.DEFAULT_CACHE_TTL_MS).toBe(600_000);
    expect(result.value.DEFAULT_CHECKPOINT_TTL_MS).toBe(172_800_000);
  });

  // Ten blocks that differed only in which env var carried which bad value, and
  // all asserted the same two things. As a table, the set of numeric fields
  // actually guarded — and the shape of value each one rejects — is readable at
  // a glance, and a newly-bounded field is one row rather than a copy-paste.
  it.each([
    ["PORT", "0", "below its min of 1"],
    ["PORT", "-1", "negative"],
    ["PORT", "70000", "above its max of 65535"],
    ["PORT", "", "empty (coerces to 0, below min)"],
    ["PORT", "3.5", "fractional"],
    ["BIND_ADDRESS", "localhost", "a name"],
    ["BIND_ADDRESS", "127.0.0.1:3000", "an address with a port"],
    ["BIND_ADDRESS", "", "empty (which could be read as every interface)"],
    ["MAX_GLOBAL_CONCURRENCY", "0", "zero"],
    ["MAX_GLOBAL_CONCURRENCY", "-5", "negative"],
    ["DAGS_POLL_INTERVAL_MS", "500", "below its min of 1000"],
    ["DEFAULT_DAG_TIMEOUT_MS", "0", "zero"],
    ["CIRCUIT_BREAKER_THRESHOLD", "0", "zero"],
  ] as const)("rejects %s when it is %s", (field, value) => {
    const result = parseHostConfig({ ...validEnv, [field]: value });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.kind).toBe("config-invalid");
  });

  it.each(["127.0.0.1", "::1", "::"])("takes %p for BIND_ADDRESS", (address) => {
    expect(parseHostConfig({ ...validEnv, BIND_ADDRESS: address })).toMatchObject({ ok: true, value: { BIND_ADDRESS: address } });
  });

  it("rejects DEFAULT_DAG_TIMEOUT_MS exceeding MAX_DAG_TIMEOUT_MS", () => {
    const result = parseHostConfig({
      ...validEnv,
      DEFAULT_DAG_TIMEOUT_MS: "200000",
      MAX_DAG_TIMEOUT_MS: "100000",
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.kind).toBe("config-invalid");
    if (result.error.kind === "config-invalid") {
      expect(result.error.message).toContain("DEFAULT_DAG_TIMEOUT_MS");
    }
  });

  it("accepts DEFAULT_DAG_TIMEOUT_MS equal to MAX_DAG_TIMEOUT_MS", () => {
    const result = parseHostConfig({
      ...validEnv,
      DEFAULT_DAG_TIMEOUT_MS: "60000",
      MAX_DAG_TIMEOUT_MS: "60000",
    });
    expect(result.ok).toBe(true);
  });

  // Realm JWT split-horizon JWKS pairing — REALM_JWKS_URL is a key-fetch override
  // for the realm JWT path, which is gated on REALM_JWT_ISSUER. Setting the URL
  // alone is a silent no-op (host never builds the verifier), so it is rejected at
  // boot like every other paired field, rather than being silently ignored.
  it("rejects REALM_JWKS_URL set without REALM_JWT_ISSUER (silent no-op guard)", () => {
    const result = parseHostConfig({
      ...validEnv,
      REALM_JWKS_URL: "https://keycloak.svc/realms/fugue/protocol/openid-connect/certs",
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.kind).toBe("config-invalid");
    if (result.error.kind !== "config-invalid") return;
    expect(result.error.message).toContain("REALM_JWKS_URL");
    expect(result.error.message).toContain("REALM_JWT_ISSUER");
  });

  it("accepts REALM_JWKS_URL when REALM_JWT_ISSUER is also set (split-horizon JWKS)", () => {
    const result = parseHostConfig({
      ...validEnv,
      REALM_JWT_ISSUER: "https://auth.example.com/realms/fugue",
      REALM_JWKS_URL: "https://keycloak.svc/realms/fugue/protocol/openid-connect/certs",
    });
    expect(result.ok).toBe(true);
  });

  it("accepts REALM_JWT_ISSUER alone (verifier derives the /certs JWKS endpoint)", () => {
    const result = parseHostConfig({
      ...validEnv,
      REALM_JWT_ISSUER: "https://auth.example.com/realms/fugue",
    });
    expect(result.ok).toBe(true);
  });
});

describe("FugueYamlSchema", () => {
  it("parses valid YAML with only required field (team)", () => {
    const result = parseFugueYaml({ team: "platform" }, "/dags/foo/fugue.yaml");
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.team).toBe("platform");
    expect(result.value.env).toEqual([]);
  });

  it("parses valid YAML with all fields", () => {
    const data = {
      team: "ml-team",
      owner: "alice",
      env: ["API_KEY", "SECRET"],
      maxConcurrent: 5,
      timeoutMs: 30_000,
      route: "/custom/path",
      cacheTtlMs: 60_000,
      checkpointTtlMs: 3_600_000,
    };
    const result = parseFugueYaml(data, "/dags/foo/fugue.yaml");
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.team).toBe("ml-team");
    expect(result.value.owner).toBe("alice");
    expect(result.value.env).toEqual(["API_KEY", "SECRET"]);
    expect(result.value.maxConcurrent).toBe(5);
    expect(result.value.timeoutMs).toBe(30_000);
    expect(result.value.route).toBe("/custom/path");
    expect(result.value.cacheTtlMs).toBe(60_000);
    expect(result.value.checkpointTtlMs).toBe(3_600_000);
  });

  it("rejects missing team field (FR-100)", () => {
    const result = parseFugueYaml({ owner: "bob" }, "/dags/bar/fugue.yaml");
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.kind).toBe("validation-failed");
    if (result.error.kind !== "validation-failed") return;
    expect(result.error.path).toBe("/dags/bar/fugue.yaml");
    expect(result.error.issues.length).toBeGreaterThan(0);
  });

  it("rejects invalid types", () => {
    const result = parseFugueYaml(
      { team: "x", maxConcurrent: "not-a-number" },
      "/dags/baz/fugue.yaml",
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.kind).toBe("validation-failed");
  });

  it("provides default empty env array when omitted", () => {
    const result = parseFugueYaml({ team: "test" }, "/dags/foo/fugue.yaml");
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.env).toEqual([]);
  });

  it("supports per-DAG TTL overrides (FR-041)", () => {
    const result = parseFugueYaml(
      { team: "data", cacheTtlMs: 120_000, checkpointTtlMs: 86_400_000 },
      "/dags/etl/fugue.yaml",
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.cacheTtlMs).toBe(120_000);
    expect(result.value.checkpointTtlMs).toBe(86_400_000);
  });

  it("leaves optional TTL fields undefined when not specified", () => {
    const result = parseFugueYaml({ team: "test" }, "/dags/x/fugue.yaml");
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.cacheTtlMs).toBeUndefined();
    expect(result.value.checkpointTtlMs).toBeUndefined();
  });

  // These mirror the constraints on DagRegistrationSchema.config — applyFugueYaml merges
  // fugue.yaml straight into the resolved config, so a zero/negative would otherwise reach
  // runtime (maxConcurrent: 0 wedges the DAG at 429; negative TTL → bad Redis expiry).
  it("rejects an empty team (drives authorization isolation)", () => {
    expect(parseFugueYaml({ team: "" }, "/dags/x/fugue.yaml").ok).toBe(false);
  });

  it("rejects zero or negative maxConcurrent", () => {
    expect(parseFugueYaml({ team: "t", maxConcurrent: 0 }, "/dags/x/fugue.yaml").ok).toBe(false);
    expect(parseFugueYaml({ team: "t", maxConcurrent: -1 }, "/dags/x/fugue.yaml").ok).toBe(false);
  });

  it("rejects non-positive TTL overrides", () => {
    expect(parseFugueYaml({ team: "t", cacheTtlMs: 0 }, "/dags/x/fugue.yaml").ok).toBe(false);
    expect(parseFugueYaml({ team: "t", checkpointTtlMs: -5 }, "/dags/x/fugue.yaml").ok).toBe(false);
  });

  it("rejects fractional maxConcurrent / TTLs (must be integers)", () => {
    expect(parseFugueYaml({ team: "t", maxConcurrent: 2.5 }, "/dags/x/fugue.yaml").ok).toBe(false);
    expect(parseFugueYaml({ team: "t", cacheTtlMs: 1.5 }, "/dags/x/fugue.yaml").ok).toBe(false);
  });

  // ── llmBudgetTokens (FR-101) — the per-run budget the metered-llm decorator enforces ──
  it("parses llmBudgetTokens when present (FR-101)", () => {
    const result = parseFugueYaml({ team: "t", llmBudgetTokens: 50_000 }, "/dags/x/fugue.yaml");
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.llmBudgetTokens).toBe(50_000);
  });

  it("leaves llmBudgetTokens undefined when absent (FR-106 — no budget, no enforcement)", () => {
    const result = parseFugueYaml({ team: "t" }, "/dags/x/fugue.yaml");
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.llmBudgetTokens).toBeUndefined();
  });

  it("rejects zero, negative, fractional, and non-number llmBudgetTokens (int + positive)", () => {
    expect(parseFugueYaml({ team: "t", llmBudgetTokens: 0 }, "/dags/x/fugue.yaml").ok).toBe(false);
    expect(parseFugueYaml({ team: "t", llmBudgetTokens: -100 }, "/dags/x/fugue.yaml").ok).toBe(false);
    expect(parseFugueYaml({ team: "t", llmBudgetTokens: 1000.5 }, "/dags/x/fugue.yaml").ok).toBe(false);
    expect(parseFugueYaml({ team: "t", llmBudgetTokens: "50000" }, "/dags/x/fugue.yaml").ok).toBe(false);
  });
});

// ── The postcondition and the schema must agree (round-13 A10) ───────────────
// `withLlmPostcondition` re-checks, on the PARSED config, the same
// provider/credential pairing the schema's `superRefine` already rejected. Its
// failure branch is therefore unreachable through `parseHostConfig` — which is
// exactly the risk: nothing proved the two stayed in step, so a `superRefine`
// that loosened (or a postcondition that tightened) would surface as a
// `config-invalid` naming an internal postcondition rather than the missing
// variable, and no test would notice.

describe("LLM provider postcondition agrees with the schema", () => {
  const base = {
    DAGS_REPO_URL: "https://github.com/org/dags.git",
    REDIS_URL: "redis://localhost:6379",
    ADMIN_TOKEN: "test-admin-token-long-enough",
  };

  const POSTCONDITION_MESSAGE =
    "LLM provider configuration did not satisfy its parsed postcondition";

  const AZURE = {
    AZURE_OPENAI_ENDPOINT: "https://example.openai.azure.com",
    AZURE_OPENAI_API_KEY: "azure-key",
    AZURE_OPENAI_DEPLOYMENT: "deploy",
    AZURE_OPENAI_MODEL: "gpt-4o",
  };

  /** Every provider, fully credentialed and with each credential dropped in turn. */
  const cases: ReadonlyArray<Record<string, string | undefined>> = [
    { LLM_PROVIDER: "anthropic", ANTHROPIC_API_KEY: "sk-ant" },
    { LLM_PROVIDER: "anthropic" },
    { LLM_PROVIDER: "anthropic", ANTHROPIC_API_KEY: "" },
    { LLM_PROVIDER: "openai", OPENAI_API_KEY: "sk-openai" },
    { LLM_PROVIDER: "openai" },
    { LLM_PROVIDER: "openai", OPENAI_API_KEY: "" },
    { LLM_PROVIDER: "azure", ...AZURE },
    ...Object.keys(AZURE).map((dropped) => ({
      LLM_PROVIDER: "azure",
      ...Object.fromEntries(Object.entries(AZURE).filter(([k]) => k !== dropped)),
    })),
    ...Object.keys(AZURE).map((blanked) => ({
      LLM_PROVIDER: "azure",
      ...AZURE,
      [blanked]: "",
    })),
  ];

  it("never reports a postcondition failure for an env the schema accepted", () => {
    for (const llm of cases) {
      const result = parseHostConfig({ ...base, ...llm });
      if (!result.ok && result.error.kind === "config-invalid") {
        // A rejection must name the missing variable, never the internal re-check.
        expect(result.error.message).not.toContain(POSTCONDITION_MESSAGE);
      }
    }
  });

  it("accepts exactly the fully credentialed provider configurations", () => {
    expect(parseHostConfig({ ...base, LLM_PROVIDER: "anthropic", ANTHROPIC_API_KEY: "sk-ant" }).ok)
      .toBe(true);
    expect(parseHostConfig({ ...base, LLM_PROVIDER: "openai", OPENAI_API_KEY: "sk-o" }).ok)
      .toBe(true);
    expect(parseHostConfig({ ...base, LLM_PROVIDER: "azure", ...AZURE }).ok).toBe(true);
  });

  it("rejects every partially credentialed provider configuration", () => {
    for (const llm of cases) {
      const supplied = (key: string) => {
        const value = (llm as Record<string, string | undefined>)[key];
        return typeof value === "string" && value.length > 0;
      };
      const complete =
        (llm.LLM_PROVIDER === "anthropic" && supplied("ANTHROPIC_API_KEY")) ||
        (llm.LLM_PROVIDER === "openai" && supplied("OPENAI_API_KEY")) ||
        (llm.LLM_PROVIDER === "azure" && Object.keys(AZURE).every(supplied));

      expect(parseHostConfig({ ...base, ...llm }).ok).toBe(complete);
    }
  });

  it("carries the provider's credentials onto the parsed config", () => {
    // The postcondition's real job: narrowing the union so the credential is
    // present on the returned type, not merely validated and discarded.
    const azure = parseHostConfig({ ...base, LLM_PROVIDER: "azure", ...AZURE });
    expect(azure.ok).toBe(true);
    if (azure.ok && azure.value.LLM_PROVIDER === "azure") {
      expect(azure.value.AZURE_OPENAI_DEPLOYMENT).toBe("deploy");
      expect(azure.value.AZURE_OPENAI_MODEL).toBe("gpt-4o");
    }
  });
});
