/**
 * Tests for error-handler middleware — all 4 dispatch paths.
 */

import { describe, it, expect, spyOn } from "bun:test";
import { Hono } from "hono";
import { createErrorHandler } from "../../http/middleware/error-handler.js";
import type { ErrorHandlerLogger } from "../../http/middleware/error-handler.js";
import { withStderrCaptured } from "../fixtures/stderr-capture.js";
import {
  authServiceUnavailable,
  formatHostError,
  fsPurgeFailed,
  GENERIC_SERVER_FAULT_MESSAGE,
  internalInvariantViolated,
  parseHostError,
  redisUnavailable,
  spendLedgerUnavailable,
  teamAlreadyExists,
  tenantConfigInvalid,
  tenantOverQuota,
  tenantUnknown,
  workerUnavailable,
} from "../../domain/host-error.js";
import type { HostError } from "../../domain/host-error.js";
import type {
  DelegationNotEstablishedReason,
  RunAuthorityRefusal,
  RunAuthorityRefusalStatus,
} from "../../domain/run-authority-contract.js";

// ── Test Logger ────────────────────────────────────────────────────────────

const createTestLogger = () => {
  const logs: Array<{ msg: string; data?: Record<string, unknown> | undefined }> = [];
  const logger: ErrorHandlerLogger = {
    error: (msg, data) => { logs.push({ msg, data }); },
  };
  return { logger, logs };
};

// ── Test App Factory ───────────────────────────────────────────────────────

const createApp = (
  logger: ErrorHandlerLogger,
  throwFn: () => never,
) => {
  const app = new Hono();
  app.onError(createErrorHandler(logger));
  app.get("/throw", () => { throwFn(); });
  return app;
};

// ── Tests ──────────────────────────────────────────────────────────────────

describe("error-handler middleware", () => {
  describe("Path 1: Canonical HostError at the throwing seam", () => {
    it("maps to structured response with correct status", async () => {
      const { logger } = createTestLogger();
      const hostErr: HostError = {
        kind: "dag-not-found",
        dagId: "my-dag" as any,
        available: [],
      };
      const app = createApp(logger, () => { throw new Error("dag-not-found", { cause: hostErr }); });

      const res = await app.request("/throw");
      expect(res.status).toBe(404);

      const body = await res.json();
      expect(body.ok).toBe(false);
      expect(body.error).toBe("dag-not-found");
    });

    it("includes details for input-validation-failed", async () => {
      const { logger } = createTestLogger();
      const hostErr: HostError = {
        kind: "input-validation-failed",
        dagId: "test" as any,
        issues: [{ message: "required", path: ["name"], code: "custom" } as any],
      };
      const app = createApp(logger, () => { throw new Error("validation", { cause: hostErr }); });

      const res = await app.request("/throw");
      expect(res.status).toBe(400);

      const body = await res.json();
      expect(body.details).toBeDefined();
      expect(body.details.issues).toHaveLength(1);
    });

    it("answers a value thrown without an Error like any other: a HostError by its kind, anything else as a 500", async () => {
      const { logger, logs } = createTestLogger();
      const answerTo = async (thrown: unknown) => {
        const res = await createApp(logger, () => { throw thrown; }).request("/throw");
        return [res.status, (await res.json()).error];
      };
      const hostErr: HostError = teamAlreadyExists("sales");
      expect(await answerTo(hostErr)).toEqual([409, "team-already-exists"]);
      expect(await answerTo("out of paper")).toEqual([500, "internal-error"]);
      expect(logs).toEqual([{ msg: "Unhandled error in request handler", data: expect.objectContaining({ error: "out of paper" }) }]);
    });
  });

  // ── Per-kind detail fields, asserted through a real dispatched response ────
  //
  // `rawDetailsFor` is a ts-pattern table: `.exhaustive()` guarantees every
  // HostError KIND has an arm, and nothing guarantees the arm builds the right
  // SHAPE. A swapped field name (`dagTeam` for `callerTeam`) still compiles and
  // still returns the right status — it just silently tells the client the
  // wrong thing. Round-tripping through `parseHostError` does not catch it
  // either, because that never looks at the rendered body. So each arm is
  // pinned on the body a client actually receives.
  //
  // The <500 and >=500 arms are pinned differently ON PURPOSE. For a >=500
  // status the "Path 1b" disclosure discipline replaces the body with a generic
  // one, so `rawDetailsFor`'s `dag-disabled`, `circuit-open` and
  // `worker-unavailable` arms never reach a client at all — for those the
  // observable contract is the ABSENCE of details plus the `Retry-After`
  // header, and that is what is asserted. Writing those three as if their
  // details were visible would assert something the middleware deliberately
  // does not do.
  describe("per-kind response-body details (rawDetailsFor)", () => {
    const dispatch = async (hostErr: HostError): Promise<{
      status: number;
      retryAfter: string | null;
      body: { ok: boolean; error: string; message: string; details?: Record<string, unknown> };
    }> => {
      const { logger } = createTestLogger();
      const app = createApp(logger, () => { throw new Error("boom", { cause: hostErr }); });
      const res = await app.request("/throw");
      return { status: res.status, retryAfter: res.headers.get("Retry-After"), body: await res.json() };
    };

    describe("client-facing (<500): the detail fields are rendered", () => {
      it("forbidden carries BOTH team names in their own fields", async () => {
        const { status, body } = await dispatch({
          kind: "forbidden",
          dagId: "d1" as never,
          callerTeam: "team-a",
          dagTeam: "team-b",
        });
        expect(status).toBe(403);
        expect(body.error).toBe("forbidden");
        // Compared as a whole object: a swap of the two names satisfies any
        // assertion that only checks each field is present.
        expect(body.details).toEqual({ callerTeam: "team-a", dagTeam: "team-b" });
      });

      it("timeout carries timeoutMs", async () => {
        const { status, body } = await dispatch({
          kind: "timeout",
          dagId: "d1" as never,
          runId: "r1" as never,
          timeoutMs: 30_000,
        });
        expect(status).toBe(408);
        expect(body.details).toEqual({ timeoutMs: 30_000 });
      });

      it("dag-not-found carries the available list", async () => {
        const { status, body } = await dispatch({
          kind: "dag-not-found",
          dagId: "nope" as never,
          available: ["a", "b"] as never,
        });
        expect(status).toBe(404);
        expect(body.details).toEqual({ available: ["a", "b"] });
      });

      it("tenant-over-quota names the caller's OWN tenant and scopes it (FR-041)", async () => {
        const { status, retryAfter, body } = await dispatch({
          kind: "tenant-over-quota",
          tenant: "acme" as never,
          retryAfterSeconds: 7 as never,
        });
        expect(status).toBe(429);
        expect(body.details).toEqual({ scope: "tenant", tenant: "acme" });
        expect(retryAfter).toBe("7");
      });

      it("the two concurrency kinds are distinguishable by scope", async () => {
        const global = await dispatch({ kind: "global-concurrency-exceeded" });
        expect(global.status).toBe(429);
        expect(global.body.details).toEqual({ scope: "global" });

        const perDag = await dispatch({ kind: "dag-concurrency-exceeded", dagId: "slow" as never });
        expect(perDag.status).toBe(429);
        expect(perDag.body.details).toEqual({ scope: "dag", dagId: "slow" });
      });

      it("run-authority-refused carries the typed refusal as its details", async () => {
        const refusal = { kind: "identity-binding-mismatch", field: "oid" } as const;
        const { status, body } = await dispatch({ kind: "run-authority-refused", refusal });
        expect(status).toBe(403);
        expect(body.error).toBe("run-authority-refused");
        expect(body.details).toEqual({ refusal });
      });

      it("AS-022: a delegated-token-required refusal answers 401 naming the header and the audience", async () => {
        const audience = "b1e2c3d4-5f60-4718-a9b0-c1d2e3f4a5b6";
        const refusal = {
          kind: "delegated-token-required",
          requirements: [{ nodeId: "read", capability: "msgraph:calendar.read" }],
          audience,
        };
        const { status, body } = await dispatch({ kind: "run-authority-refused", refusal } as never);
        expect(status).toBe(401);
        expect(body.message).toContain("X-Fugue-Delegated-Authorization");
        expect(body.message).toContain(audience);
        expect(body.details).toEqual({ refusal });
      });

      it("FR-027: run-not-awaiting-reauthorization answers 409 naming the run, with no details", async () => {
        const { status, retryAfter, body } = await dispatch({ kind: "run-not-awaiting-reauthorization", runId: "run-9" as never });
        expect(status).toBe(409);
        expect(retryAfter).toBeNull();
        expect(body.error).toBe("run-not-awaiting-reauthorization");
        expect(body.message).toBe("run 'run-9' is not awaiting re-authorization");
        expect(body.details).toBeUndefined();
      });

      it("tenant-unknown discloses NOTHING (FR-040)", async () => {
        const { status, body } = await dispatch({ kind: "tenant-unknown" });
        expect(status).toBe(404);
        // No tenant id, no "available" — nothing that could confirm another
        // tenant's existence.
        expect(body.details).toBeUndefined();
      });
    });

    describe(">=500: details are withheld; the Retry-After header is the contract", () => {
      it("dag-disabled withholds its reason from the body", async () => {
        const { status, body } = await dispatch({
          kind: "dag-disabled",
          dagId: "d1" as never,
          reason: "quarantined by operator",
        });
        expect(status).toBe(503);
        expect(body.error).toBe("dag-disabled");
        expect(body.details).toBeUndefined();
      });

      it("circuit-open withholds retryAfterSeconds from the body but sends the header", async () => {
        const { status, retryAfter, body } = await dispatch({
          kind: "circuit-open",
          dagId: "d1" as never,
          retryAfterSeconds: 42 as never,
        });
        expect(status).toBe(503);
        expect(body.details).toBeUndefined();
        // The header is how a client learns when to retry on this path.
        expect(retryAfter).toBe("42");
      });

      it("worker-unavailable withholds the tenant from the body but sends the header", async () => {
        const { status, retryAfter, body } = await dispatch({
          kind: "worker-unavailable",
          tenant: "acme" as never,
        });
        expect(status).toBe(503);
        expect(body.details).toBeUndefined();
        expect(retryAfter).toBe("5");
      });
    });

    describe("run-authority-refused: curated at every status, so a >=500 refusal keeps its message and details", () => {
      it("capability-unknown answers 503 naming every node and capability, logged once as IN-28's operator line, never as a server fault", async () => {
        const { logger, logs } = createTestLogger();
        const refusal = {
          kind: "capability-unknown",
          capabilities: [{ nodeId: "read", capability: "msgraph:files.write" }],
        };
        const app = createApp(logger, () => { throw new Error("refused", { cause: { kind: "run-authority-refused", refusal } }); });
        const res = await app.request("/throw");
        const body = await res.json() as { error: string; message: string; details?: unknown };
        expect(res.status).toBe(503);
        expect(body.error).toBe("run-authority-refused");
        expect(body.message).toContain("'msgraph:files.write'");
        expect(body.message).toContain("'read'");
        expect(body.details).toEqual({ refusal });
        expect(res.headers.get("Retry-After")).toBeNull();
        expect(logs.map((l) => l.msg)).toEqual(["run authority refused at a server status"]);
      });

      it("every delegation-not-established reason keeps its details at its own status", async () => {
        // A Record over the production reason union: a reason added there fails
        // to compile here until its row is written, and a stale row is refused.
        const statuses = {
          refused: 403,
          "federation-rejected": 502,
          "grant-missing": 403,
          unreachable: 503,
          unconfigured: 503,
          defect: 500,
          "window-closed": 503,
        } as const satisfies Record<DelegationNotEstablishedReason, RunAuthorityRefusalStatus>;
        const isReason = (key: string): key is DelegationNotEstablishedReason => Object.hasOwn(statuses, key);
        for (const [reason, expected] of Object.entries(statuses)) {
          if (!isReason(reason)) throw new Error(`not a reason: ${reason}`);
          const refusal: RunAuthorityRefusal = { kind: "delegation-not-established", reason };
          const { status, body } = await dispatch({ kind: "run-authority-refused", refusal });
          expect([reason, status]).toEqual([reason, expected]);
          expect(body.details).toEqual({ refusal });
        }
      });
    });
  });

  describe("Path 2: Error with HostError as .cause", () => {
    it("unwraps cause and maps to correct status", async () => {
      const { logger } = createTestLogger();
      const hostErr: HostError = {
        kind: "dag-concurrency-exceeded",
        dagId: "slow-dag" as any,
      };
      const wrapped = new Error("DAG execution failed", { cause: hostErr });
      const app = createApp(logger, () => { throw wrapped; });

      const res = await app.request("/throw");
      expect(res.status).toBe(429);

      const body = await res.json();
      expect(body.error).toBe("dag-concurrency-exceeded");
    });

    it("includes Retry-After header for concurrency errors", async () => {
      const { logger } = createTestLogger();
      const hostErr: HostError = {
        kind: "global-concurrency-exceeded",
      };
      const wrapped = new Error("limit hit", { cause: hostErr });
      const app = createApp(logger, () => { throw wrapped; });

      const res = await app.request("/throw");
      expect(res.headers.get("Retry-After")).toBe("5");
    });
  });

  describe("Path 3: Error with frameworkErrorKind", () => {
    it("returns 500 with the framework error kind", async () => {
      const { logger, logs } = createTestLogger();
      const err = Object.assign(new Error("node execution failed"), {
        frameworkErrorKind: "node-crash",
      });
      const app = createApp(logger, () => { throw err; });

      const res = await app.request("/throw");
      expect(res.status).toBe(500);

      const body = await res.json();
      expect(body.error).toBe("node-crash");
      // Message is sanitized to kind-based template (not raw thrown.message)
      expect(body.message).toBe("Framework error: node-crash");

      // Must be logged
      expect(logs.length).toBeGreaterThan(0);
      expect(logs[0]!.msg).toBe("Framework error in request handler");
      expect(logs[0]!.data?.kind).toBe("node-crash");
    });

    it("does not reflect malformed, accessor-backed, or off-union markers", async () => {
      const accessorBacked = new Error("accessor marker");
      Object.defineProperty(accessorBacked, "frameworkErrorKind", {
        get: () => "node-crash",
      });
      const cases = [
        Object.assign(new Error("off union"), { frameworkErrorKind: "node-execution-error" }),
        Object.assign(new Error("malformed"), { frameworkErrorKind: 42 }),
        accessorBacked,
      ];

      for (const thrown of cases) {
        const { logger, logs } = createTestLogger();
        const res = await createApp(logger, () => { throw thrown; }).request("/throw");
        expect(res.status).toBe(500);
        expect(await res.json()).toMatchObject({ error: "internal-error" });
        expect(logs).toHaveLength(1);
        expect(logs[0]?.msg).toBe("Unhandled error in request handler");
      }
    });
  });

  describe("Path 1b: >=500 HostError — generic body, full server-side log (info-disclosure)", () => {
    it("internal-invariant-violated → 500 with generic message, no details, no leaked internals; logs full detail", async () => {
      const { logger, logs } = createTestLogger();
      const hostErr: HostError = {
        kind: "internal-invariant-violated",
        message: "secret internal detail",
        context: { forged: "forged-tenant-id-xyz" },
      };
      const app = createApp(logger, () => { throw new Error("invariant", { cause: hostErr }); });

      const res = await app.request("/throw");

      // (1) status is the expected 5xx
      expect(res.status).toBe(500);

      const raw = await res.text();
      const body = JSON.parse(raw);

      // (2) generic client message, NO details field
      expect(body.ok).toBe(false);
      expect(body.error).toBe("internal-invariant-violated");
      expect(body.message).toBe("An unexpected error occurred");
      expect(body.details).toBeUndefined();

      // (3) serialized body must NOT contain raw message/context text
      expect(raw).not.toContain("secret internal detail");
      expect(raw).not.toContain("forged-tenant-id-xyz");

      // (4) logger.error WAS called with the full detail + context server-side
      expect(logs.length).toBe(1);
      expect(logs[0]!.msg).toBe("Host error in request handler");
      expect(logs[0]!.data?.kind).toBe("internal-invariant-violated");
      expect(logs[0]!.data?.detail).toContain("secret internal detail");
      expect(logs[0]!.data?.context).toEqual({ forged: "forged-tenant-id-xyz" });
    });

    it("worker-unavailable → 503 with generic message, no details, Retry-After preserved; logs full detail", async () => {
      const { logger, logs } = createTestLogger();
      const hostErr: HostError = {
        kind: "worker-unavailable",
        tenant: "acme-secret-tenant" as any,
      };
      const wrapped = new Error("worker down", { cause: hostErr });
      const app = createApp(logger, () => { throw wrapped; });

      const res = await app.request("/throw");

      // (1) status is the expected 5xx
      expect(res.status).toBe(503);

      const raw = await res.text();
      const body = JSON.parse(raw);

      // (2) generic client message, NO details field (so the tenant id is not echoed)
      expect(body.message).toBe("An unexpected error occurred");
      expect(body.details).toBeUndefined();

      // (3) serialized body must NOT leak the tenant id carried by the error
      expect(raw).not.toContain("acme-secret-tenant");

      // Retry-After is safe to advertise on the 503 path and must be preserved.
      expect(res.headers.get("Retry-After")).toBe("5");

      // (4) full detail (incl. tenant) logged server-side only
      expect(logs.length).toBe(1);
      expect(logs[0]!.msg).toBe("Host error in request handler");
      expect(logs[0]!.data?.kind).toBe("worker-unavailable");
      expect(logs[0]!.data?.detail).toContain("acme-secret-tenant");
    });

    it("auth-service-unavailable → 503 with the redacted generic body, no details, no Retry-After; logs the operation", async () => {
      const { logger, logs } = createTestLogger();
      const hostErr = authServiceUnavailable("jwks-secret-operation");
      const app = createApp(logger, () => { throw new Error("jwks down", { cause: hostErr }); });

      const res = await app.request("/throw");
      expect(res.status).toBe(503);

      const raw = await res.text();
      expect(JSON.parse(raw)).toEqual({
        ok: false,
        error: "auth-service-unavailable",
        message: GENERIC_SERVER_FAULT_MESSAGE,
      });
      expect(raw).not.toContain("jwks-secret-operation");
      expect(res.headers.get("Retry-After")).toBeNull();

      expect(formatHostError(hostErr)).toBe("authentication service unavailable during 'jwks-secret-operation'");
      expect(logs.length).toBe(1);
      expect(logs[0]!.data?.kind).toBe("auth-service-unavailable");
      expect(logs[0]!.data?.detail).toContain("jwks-secret-operation");
    });

    it("AS-009: capability-catalog-invalid → 500 with generic message, no details; logs every named capability", async () => {
      const { logger, logs } = createTestLogger();
      const hostErr = {
        kind: "capability-catalog-invalid",
        faults: [
          { kind: "authority-missing", capability: "msgraph:files.read" },
          { kind: "authority-unknown", capability: "crm:accounts.read" },
        ],
      };
      const app = createApp(logger, () => { throw new Error("boot", { cause: hostErr }); });

      const res = await app.request("/throw");
      const raw = await res.text();
      const body = JSON.parse(raw);

      expect(res.status).toBe(500);
      expect(body.error).toBe("capability-catalog-invalid");
      expect(body.message).toBe("An unexpected error occurred");
      expect(body.details).toBeUndefined();
      expect(raw).not.toContain("msgraph:files.read");
      expect(logs.length).toBe(1);
      expect(logs[0]!.data?.kind).toBe("capability-catalog-invalid");
      expect(logs[0]!.data?.detail).toContain("'msgraph:files.read'");
      expect(logs[0]!.data?.detail).toContain("'crm:accounts.read'");
    });

    it("AS-013: identity-config-invalid → 500 with generic message, no details; logs every named agent client", async () => {
      const { logger, logs } = createTestLogger();
      const hostErr = {
        kind: "identity-config-invalid",
        faults: [
          { kind: "identity-model-missing" },
          { kind: "agent-identity-missing", agentClientIds: ["fugue-agent-mail", "fugue-agent-ops"] },
        ],
      };
      const app = createApp(logger, () => { throw new Error("boot", { cause: hostErr }); });

      const res = await app.request("/throw");
      const raw = await res.text();
      const body = JSON.parse(raw);

      expect(res.status).toBe(500);
      expect(body.error).toBe("identity-config-invalid");
      expect(body.message).toBe("An unexpected error occurred");
      expect(body.details).toBeUndefined();
      expect(raw).not.toContain("fugue-agent-mail");
      expect(logs.length).toBe(1);
      expect(logs[0]!.data?.kind).toBe("identity-config-invalid");
      expect(logs[0]!.data?.detail).toContain("ENTRA_IDENTITY_MODEL");
      expect(logs[0]!.data?.detail).toContain("'fugue-agent-mail'");
      expect(logs[0]!.data?.detail).toContain("'fugue-agent-ops'");
    });
  });

  describe("first-party HostError smart constructors", () => {
    it("return frozen records and deeply snapshot owned context", () => {
      const nested = { values: ["initial"] };
      const sourceContext: Record<string, unknown> = { operation: "initial", nested };
      const invariant = internalInvariantViolated("failed", sourceContext);
      sourceContext.operation = "mutated";
      nested.values.push("mutated");

      const constructed: readonly HostError[] = [
        redisUnavailable("get"),
        authServiceUnavailable("jwt-verify"),
        spendLedgerUnavailable("read", "failed"),
        fsPurgeFailed("failed"),
        teamAlreadyExists("eng"),
        tenantConfigInvalid("invalid"),
        tenantUnknown(),
        tenantOverQuota("tenant" as never, 7),
        workerUnavailable("tenant" as never),
        invariant,
      ];

      expect(constructed.every(Object.isFrozen)).toBe(true);
      expect(invariant.kind).toBe("internal-invariant-violated");
      if (invariant.kind === "internal-invariant-violated") {
        expect(invariant.context).toEqual({
          operation: "initial",
          nested: { values: ["initial"] },
        });
        expect(invariant.context).not.toBe(sourceContext);
        expect(Object.isFrozen(invariant.context)).toBe(true);
        const snapshottedNested = invariant.context.nested as { readonly values: readonly string[] };
        expect(snapshottedNested).not.toBe(nested);
        expect(Object.isFrozen(snapshottedNested)).toBe(true);
        expect(Object.isFrozen(snapshottedNested.values)).toBe(true);
      }
    });

    it("fails closed to a frozen non-sensitive context for cyclic or hostile input", () => {
      const cyclic: Record<string, unknown> = { secret: "must-not-retain" };
      cyclic.self = cyclic;
      const hostile = Object.defineProperty({}, "secret", {
        enumerable: true,
        get: () => { throw new Error("hostile getter secret"); },
      }) as Record<string, unknown>;

      for (const source of [cyclic, hostile]) {
        const invariant = internalInvariantViolated("failed", source);
        if (invariant.kind !== "internal-invariant-violated") throw new Error("expected invariant");
        expect(invariant.context).toEqual({ contextSnapshot: "unavailable" });
        expect(Object.isFrozen(invariant.context)).toBe(true);
        expect(JSON.stringify(invariant.context)).not.toContain("secret");
      }
    });
  });

  describe("HostError runtime recognition", () => {
    const issue = { code: "custom", message: "invalid", path: ["field"] } as never;
    const validVariants: readonly HostError[] = [
      { kind: "git-clone-failed", url: "repo", message: "failed" },
      { kind: "git-pull-failed", message: "failed" },
      { kind: "git-timeout", operation: "pull" },
      { kind: "git-spawn-failed", operation: "clone", message: "failed" },
      { kind: "import-failed", path: "/dag", message: "failed", stack: "stack" },
      { kind: "validation-failed", path: "/dag", issues: [issue] },
      { kind: "no-default-export", path: "/dag" },
      { kind: "dag-not-found", dagId: "dag" as never, available: ["other" as never] },
      { kind: "dag-disabled", dagId: "dag" as never, reason: "disabled" },
      { kind: "circuit-open", dagId: "dag" as never, retryAfterSeconds: 30 as never },
      { kind: "global-concurrency-exceeded" },
      { kind: "dag-concurrency-exceeded", dagId: "dag" as never },
      { kind: "timeout", dagId: "dag" as never, runId: "run" as never, timeoutMs: 10 },
      { kind: "redis-unavailable", operation: "get" },
      { kind: "auth-service-unavailable", operation: "jwt-verify" },
      { kind: "spend-ledger-unavailable", backend: "file", operation: "read", message: "failed" },
      { kind: "bun-install-failed", message: "failed" },
      { kind: "config-invalid", message: "failed" },
      { kind: "tenant-config-invalid", message: "failed" },
      { kind: "input-validation-failed", dagId: "dag" as never, issues: [issue] },
      { kind: "dag-validation-failed", dagId: "dag" as never, reason: "shape", message: "failed" },
      { kind: "body-parse-failed", dagId: "dag" as never, message: "failed" },
      { kind: "discovery-failed", dagsRoot: "/dags", message: "failed" },
      { kind: "async-result-expired", runId: "run" as never },
      { kind: "run-not-found", runId: "run" as never },
      { kind: "run-lease-lost", runId: "run" as never },
      { kind: "run-not-suspended", runId: "run" as never, status: "running" },
      { kind: "run-not-awaiting-reauthorization", runId: "run" as never },
      { kind: "notification-failed", operation: "send" },
      { kind: "unauthorized", reason: "missing" },
      { kind: "forbidden", dagId: "dag" as never, callerTeam: "a", dagTeam: "b" },
      { kind: "team-already-exists", team: "a" },
      { kind: "team-not-found", team: "a" },
      { kind: "tenant-unknown" },
      { kind: "tenant-over-quota", tenant: "tenant" as never, retryAfterSeconds: 7 as never },
      { kind: "worker-unavailable", tenant: "tenant" as never },
      { kind: "capability-catalog-invalid", faults: [{ kind: "authority-missing", capability: "msgraph:a" }] },
      { kind: "identity-config-invalid", faults: [{ kind: "identity-model-unknown", value: "per-tenant" }] },
      {
        kind: "run-authority-refused",
        refusal: { kind: "capability-unknown", capabilities: [{ nodeId: "a" as never, capability: "msgraph:x" }] },
      },
      { kind: "internal-invariant-violated", message: "failed", context: { nested: { value: [1] } } },
      { kind: "fs-purge-failed", message: "failed" },
    ] as readonly HostError[];

    it("parses every valid variant into a fresh deeply immutable snapshot", () => {
      for (const source of validVariants) {
        const parsed = parseHostError(source);
        expect(parsed).toBeDefined();
        expect(parsed).not.toBe(source);
        expect(parsed?.kind).toBe(source.kind);
        expect(Object.isFrozen(parsed)).toBe(true);
      }

      const parsed = parseHostError(validVariants.at(-2));
      expect(parsed?.kind).toBe("internal-invariant-violated");
      if (parsed?.kind === "internal-invariant-violated") {
        const nested = parsed.context.nested as { readonly value: readonly number[] };
        expect(Object.isFrozen(parsed.context)).toBe(true);
        expect(Object.isFrozen(nested)).toBe(true);
        expect(Object.isFrozen(nested.value)).toBe(true);
      }
    });

    it("canonicalizes an explicitly undefined optional import stack to absence", () => {
      expect(parseHostError({
        kind: "import-failed",
        path: "/dag",
        message: "failed",
        stack: undefined,
      })).toEqual({ kind: "import-failed", path: "/dag", message: "failed" });
    });

    it("rejects non-canonical extra dagId, runId, and neutral fields across every variant", () => {
      for (const source of validVariants) {
        expect(parseHostError({ ...source, neutralExtra: "must-reject" })).toBeUndefined();
        if (!Object.hasOwn(source, "dagId")) {
          expect(parseHostError({ ...source, dagId: "extra-dag" })).toBeUndefined();
        }
        if (!Object.hasOwn(source, "runId")) {
          expect(parseHostError({ ...source, runId: "extra-run" })).toBeUndefined();
        }
      }
    });

    it.each([
      ["dag-not-found.dagId", { kind: "dag-not-found", dagId: "bad id", available: ["other"] }],
      ["dag-not-found.available", { kind: "dag-not-found", dagId: "dag", available: ["bad id"] }],
      ["dag-disabled.dagId", { kind: "dag-disabled", dagId: "bad id", reason: "disabled" }],
      ["circuit-open.dagId", { kind: "circuit-open", dagId: "bad id", retryAfterSeconds: 30 }],
      ["circuit-open.retryAfterSeconds negative", { kind: "circuit-open", dagId: "dag", retryAfterSeconds: -1 }],
      ["circuit-open.retryAfterSeconds fractional", { kind: "circuit-open", dagId: "dag", retryAfterSeconds: 1.5 }],
      ["circuit-open.retryAfterSeconds NaN", { kind: "circuit-open", dagId: "dag", retryAfterSeconds: Number.NaN }],
      ["circuit-open.retryAfterSeconds non-number", { kind: "circuit-open", dagId: "dag", retryAfterSeconds: "30" }],
      ["dag-concurrency-exceeded.dagId", { kind: "dag-concurrency-exceeded", dagId: "bad id" }],
      ["timeout.dagId", { kind: "timeout", dagId: "bad id", runId: "run", timeoutMs: 10 }],
      ["timeout.runId", { kind: "timeout", dagId: "dag", runId: "bad id", timeoutMs: 10 }],
      ["input-validation-failed.dagId", { kind: "input-validation-failed", dagId: "bad id", issues: [issue] }],
      ["dag-validation-failed.dagId", { kind: "dag-validation-failed", dagId: "bad id", reason: "shape", message: "failed" }],
      ["body-parse-failed.dagId", { kind: "body-parse-failed", dagId: "bad id", message: "failed" }],
      ["async-result-expired.runId", { kind: "async-result-expired", runId: "bad id" }],
      ["run-not-found.runId", { kind: "run-not-found", runId: "bad id" }],
      ["run-lease-lost.runId", { kind: "run-lease-lost", runId: "bad id" }],
      ["run-not-suspended.runId", { kind: "run-not-suspended", runId: "bad id", status: "running" }],
      ["run-not-awaiting-reauthorization.runId", { kind: "run-not-awaiting-reauthorization", runId: "bad id" }],
      ["forbidden.dagId", { kind: "forbidden", dagId: "bad id", callerTeam: "a", dagTeam: "b" }],
      ["tenant-over-quota.tenant malformed", { kind: "tenant-over-quota", tenant: "bad id", retryAfterSeconds: 7 }],
      ["tenant-over-quota.tenant reserved", { kind: "tenant-over-quota", tenant: "tenants", retryAfterSeconds: 7 }],
      ["worker-unavailable.tenant malformed", { kind: "worker-unavailable", tenant: "bad id" }],
      ["worker-unavailable.tenant reserved", { kind: "worker-unavailable", tenant: "supervisor" }],
      ["run-authority-refused.refusal.capabilities[].nodeId", {
        kind: "run-authority-refused",
        refusal: { kind: "capability-unknown", capabilities: [{ nodeId: "bad id", capability: "msgraph:x" }] },
      }],
      ["run-authority-refused.refusal.dagId", {
        kind: "run-authority-refused",
        refusal: { kind: "agent-client-unmapped", dagId: "bad id" },
      }],
    ])("rejects an invalid identifier-bearing variant: %s", (_field, candidate) => {
      expect(parseHostError(candidate)).toBeUndefined();
    });

    it("is total for throwing getters and revoked proxies", async () => {
      const throwingGetter = Object.defineProperty({}, "kind", {
        enumerable: true,
        get: () => { throw new Error("getter trap"); },
      });
      const revoked = Proxy.revocable({ kind: "tenant-unknown" }, {});
      revoked.revoke();

      expect(parseHostError(throwingGetter)).toBeUndefined();
      expect(parseHostError(revoked.proxy)).toBeUndefined();

      for (const hostile of [throwingGetter, revoked.proxy]) {
        const { logger } = createTestLogger();
        const wrapped = new Error("wrapped hostile cause", { cause: hostile });
        const app = createApp(logger, () => { throw wrapped; });
        const res = await app.request("/throw");
        expect(res.status).toBe(500);
        expect(await res.json()).toMatchObject({ error: "internal-error" });
      }
    });

    it("snapshots each field once so later mutation and getter drift cannot change policy", () => {
      let reads = 0;
      const source = {
        kind: "tenant-config-invalid",
        get message() {
          reads += 1;
          return reads === 1 ? "first" : "drifted";
        },
      };

      const parsed = parseHostError(source);
      expect(parsed).toEqual({ kind: "tenant-config-invalid", message: "first" });
      expect(reads).toBe(1);
      expect(Object.isFrozen(parsed)).toBe(true);
    });

    it("rejects malformed issue elements for both validation variants", () => {
      const base = { message: "invalid", path: [] };
      const malformedIssues = [
        [null],
        [{ code: "custom", message: "missing path" }],
        [{ code: "custom", message: "bad path", path: {} }],
        [{ code: "not-a-zod-code", message: "bad code", path: [] }],
        [{ ...base, code: "invalid_type" }],
        [{ ...base, code: "too_big", origin: "number" }],
        [{ ...base, code: "too_small", minimum: 1 }],
        [{ ...base, code: "invalid_format" }],
        [{ ...base, code: "invalid_format", format: "regex" }],
        [{ ...base, code: "invalid_format", format: "starts_with" }],
        [{ ...base, code: "invalid_format", format: "ends_with" }],
        [{ ...base, code: "invalid_format", format: "includes" }],
        [{ ...base, code: "invalid_format", format: "regex", pattern: 42 }],
        [{ ...base, code: "invalid_format", format: "starts_with", prefix: 42 }],
        [{ ...base, code: "invalid_format", format: "ends_with", suffix: 42 }],
        [{ ...base, code: "invalid_format", format: "includes", includes: 42 }],
        [{ ...base, code: "not_multiple_of" }],
        [{ ...base, code: "unrecognized_keys", keys: ["ok", 1] }],
        [{ ...base, code: "invalid_union", errors: [[{ ...base, code: "too_big" }]] }],
        [{ ...base, code: "invalid_key", origin: "record" }],
        [{ ...base, code: "invalid_element", origin: "set", issues: [] }],
        [{ ...base, code: "invalid_value", values: [{}] }],
        [{ ...base, code: "custom", params: [] }],
      ];
      for (const issues of malformedIssues) {
        expect(parseHostError({ kind: "validation-failed", path: "/dag", issues }))
          .toBeUndefined();
        expect(parseHostError({ kind: "input-validation-failed", dagId: "dag", issues }))
          .toBeUndefined();
      }
    });

    it("accepts every canonical Zod issue discriminant and specialized format payload", () => {
      const custom = {
        code: "custom",
        message: "custom failed",
        path: [],
        params: { threshold: 3n },
      };
      const issues = [
        { code: "invalid_type", message: "type", path: ["value"], expected: "string" },
        { code: "too_big", message: "big", path: ["value"], origin: "bigint", maximum: 10n, inclusive: true },
        { code: "too_small", message: "small", path: ["value"], origin: "bigint", minimum: 1n, exact: false },
        { code: "invalid_format", message: "email", path: ["email"], format: "email" },
        { code: "invalid_format", message: "regex", path: [], format: "regex", pattern: "^[a-z]+$" },
        { code: "invalid_format", message: "prefix", path: [], format: "starts_with", prefix: "pre" },
        { code: "invalid_format", message: "suffix", path: [], format: "ends_with", suffix: "post" },
        { code: "invalid_format", message: "includes", path: [], format: "includes", includes: "middle" },
        { code: "not_multiple_of", message: "multiple", path: [], divisor: 3 },
        { code: "unrecognized_keys", message: "keys", path: [], keys: ["extra"] },
        { code: "invalid_union", message: "union", path: [], errors: [[custom]] },
        { code: "invalid_key", message: "key", path: [], origin: "record", issues: [custom] },
        { code: "invalid_element", message: "element", path: [], origin: "map", key: 2n, issues: [custom] },
        { code: "invalid_value", message: "literal", path: [], values: [1n, "one", true, null] },
        custom,
      ];

      const parsed = parseHostError({
        kind: "validation-failed",
        path: "/dag",
        issues,
      });

      expect(parsed?.kind).toBe("validation-failed");
      if (parsed?.kind !== "validation-failed") return;
      expect(parsed.issues.map((issue) => issue.code)).toEqual([
        "invalid_type",
        "too_big",
        "too_small",
        "invalid_format",
        "invalid_format",
        "invalid_format",
        "invalid_format",
        "invalid_format",
        "not_multiple_of",
        "unrecognized_keys",
        "invalid_union",
        "invalid_key",
        "invalid_element",
        "invalid_value",
        "custom",
      ]);
      expect(Object.isFrozen(parsed.issues)).toBe(true);
      expect(Object.isFrozen(parsed.issues[10])).toBe(true);
      const parsedCustom = parsed.issues.at(-1);
      expect(parsedCustom?.code).toBe("custom");
      if (parsedCustom?.code === "custom") {
        expect(Object.isFrozen(parsedCustom.params)).toBe(true);
        expect(parsedCustom.params?.threshold).toBe(3n);
      }
    });

    it("preserves bigint Zod issues internally and returns immutable JSON-safe 400 details", async () => {
      const issues = [
        { code: "too_small", message: "minimum", path: ["minimum"], origin: "bigint", minimum: 1n },
        { code: "too_big", message: "maximum", path: ["maximum"], origin: "bigint", maximum: 99n },
        { code: "invalid_value", message: "literal", path: ["literal"], values: [7n, 8n] },
      ];
      const hostErr = {
        kind: "input-validation-failed",
        dagId: "bigint-dag",
        issues,
      };
      const parsed = parseHostError(hostErr);
      expect(parsed?.kind).toBe("input-validation-failed");
      if (parsed?.kind !== "input-validation-failed") return;
      expect((parsed.issues[0] as { minimum: unknown }).minimum).toBe(1n);
      expect((parsed.issues[1] as { maximum: unknown }).maximum).toBe(99n);
      expect(Object.isFrozen(parsed.issues)).toBe(true);

      const { logger } = createTestLogger();
      const app = createApp(logger, () => {
        throw new Error("bigint validation", { cause: hostErr });
      });
      const res = await app.request("/throw");
      expect(res.status).toBe(400);
      const body = await res.json();
      expect(body).toMatchObject({
        ok: false,
        error: "input-validation-failed",
        details: {
          issues: [
            { code: "too_small", minimum: "1" },
            { code: "too_big", maximum: "99" },
            { code: "invalid_value", values: ["7", "8"] },
          ],
        },
      });
    });

    it("parses canonical recursively nested Zod issues into one frozen snapshot", () => {
      const nested = {
        code: "invalid_union",
        message: "union failed",
        path: ["payload"],
        errors: [[{
          code: "invalid_key",
          message: "key failed",
          path: [],
          origin: "record",
          issues: [{
            code: "invalid_element",
            message: "element failed",
            path: [0],
            origin: "map",
            key: "customer-id",
            issues: [{
              code: "too_big",
              message: "too large",
              path: ["amount"],
              origin: "number",
              maximum: 10,
              inclusive: true,
            }],
          }],
        }]],
      };

      const parsed = parseHostError({
        kind: "validation-failed",
        path: "/dag",
        issues: [nested],
      });

      expect(parsed?.kind).toBe("validation-failed");
      if (parsed?.kind !== "validation-failed") return;
      const union = parsed.issues[0] as Extract<(typeof parsed.issues)[number], { code: "invalid_union" }>;
      expect(union.errors[0]?.[0]?.code).toBe("invalid_key");
      expect(Object.isFrozen(union)).toBe(true);
      expect(Object.isFrozen(union.errors)).toBe(true);
      expect(Object.isFrozen(union.errors[0])).toBe(true);
      expect(Object.isFrozen(union.errors[0]?.[0])).toBe(true);
    });

    it("routes unknown and incomplete discriminated shapes to the generic path", async () => {
      for (const hostile of [
        { kind: "made-up-kind" },
        { kind: "dag-not-found" },
        { kind: "dag-not-found", dagId: "dag", available: { join: 42 } },
        { kind: "timeout", dagId: "dag", runId: "run", timeoutMs: Number.NaN },
        { kind: "tenant-over-quota", tenant: "acme", retryAfterSeconds: -1 },
      ]) {
        const { logger } = createTestLogger();
        const app = createApp(logger, () => {
          throw Object.assign(new Error("hostile"), hostile);
        });
        const res = await app.request("/throw");
        expect(res.status).toBe(500);
        expect(await res.json()).toMatchObject({ error: "internal-error" });
      }
    });

    it("rejects a hostile HostError-shaped cause without throwing in an exhaustive matcher", async () => {
      const { logger } = createTestLogger();
      const wrapped = new Error("wrapped", {
        cause: { kind: "validation-failed", path: "/tmp/dag", issues: null },
      });
      const app = createApp(logger, () => { throw wrapped; });

      const res = await app.request("/throw");
      expect(res.status).toBe(500);
      expect(await res.json()).toMatchObject({ error: "internal-error" });
    });

    it("routes a 4xx HostError lookalike with extras through the logged generic 500 path", async () => {
      const { logger, logs } = createTestLogger();
      const extraRunId = "extra-run-must-not-leak";
      const app = createApp(logger, () => {
        throw new Error("host error lookalike", {
          cause: {
            kind: "dag-not-found",
            dagId: "dag",
            available: [],
            runId: extraRunId,
            neutralExtra: "extra-detail-must-not-leak",
          },
        });
      });

      const res = await app.request("/throw");
      const raw = await res.text();
      expect(res.status).toBe(500);
      expect(JSON.parse(raw)).toMatchObject({ error: "internal-error" });
      expect(raw).not.toContain(extraRunId);
      expect(raw).not.toContain("extra-detail-must-not-leak");
      expect(logs).toHaveLength(1);
      expect(logs[0]?.msg).toBe("Unhandled error in request handler");
    });
  });

  describe("logger failure isolation", () => {
    const throwingLogger: ErrorHandlerLogger = {
      error: () => { throw new Error("logger unavailable"); },
    };

    it("preserves HostError, framework-error, and generic HTTP responses", async () => {
      const cases = [
        {
          thrown: new Error("host", {
            cause: {
              kind: "internal-invariant-violated",
              message: "invariant",
              context: {},
            },
          }),
          expectedError: "internal-invariant-violated",
        },
        {
          thrown: Object.assign(new Error("framework"), {
            frameworkErrorKind: "node-crash",
          }),
          expectedError: "node-crash",
        },
        { thrown: new Error("generic"), expectedError: "internal-error" },
      ] as const;

      for (const testCase of cases) {
        const app = createApp(throwingLogger, () => { throw testCase.thrown; });
        const { result: res } = await withStderrCaptured(() => app.request("/throw"));
        expect(res.status).toBe(500);
        expect(await res.json()).toMatchObject({ error: testCase.expectedError });
      }
    });

    it("attempts a separately guarded safe fallback when the logger throws", async () => {
      const app = createApp(throwingLogger, () => { throw new Error("generic secret"); });

      const { result: res, writes } = await withStderrCaptured(() => app.request("/throw"));
      expect(res.status).toBe(500);
      expect(await res.json()).toMatchObject({ error: "internal-error" });
      expect(writes).toHaveLength(1);
      expect(writes[0]).toContain("host diagnostic fallback");
      expect(writes[0]).toContain("logger unavailable");
    });

    it("keeps the selected response authoritative when logger and fallback both throw", async () => {
      const app = createApp(throwingLogger, () => { throw new Error("generic secret"); });
      const write = spyOn(process.stderr, "write").mockImplementation(() => { throw new Error("stderr unavailable"); });

      try {
        const res = await app.request("/throw");
        expect(res.status).toBe(500);
        expect(await res.json()).toMatchObject({ error: "internal-error" });
      } finally {
        write.mockRestore();
      }
    });
  });

  describe("Path 4: Generic unhandled Error", () => {
    it("returns 500 with sanitized message (never leaks internals)", async () => {
      const { logger } = createTestLogger();
      const app = createApp(logger, () => { throw new Error("unexpected null"); });

      const res = await app.request("/throw");
      expect(res.status).toBe(500);

      const body = await res.json();
      expect(body.ok).toBe(false);
      expect(body.error).toBe("internal-error");
      // SECURITY: message must NOT contain the thrown error's internal details
      expect(body.message).toBe("An unexpected error occurred");
      expect(body.message).not.toContain("unexpected null");
    });

    it("logs full error details server-side (not in response)", async () => {
      const { logger, logs } = createTestLogger();
      const app = createApp(logger, () => { throw new Error("oops"); });

      await app.request("/throw");

      expect(logs.length).toBe(1);
      expect(logs[0]!.msg).toBe("Unhandled error in request handler");
      expect(logs[0]!.data?.error).toBe("oops");
      expect(logs[0]!.data?.stack).toBeDefined();
    });

    it("logs a wrapped non-Error cause through total diagnostics", async () => {
      const { logger, logs } = createTestLogger();
      const wrapped = new Error("wrapper", { cause: "primitive root cause" });
      const app = createApp(logger, () => { throw wrapped; });

      const response = await app.request("/throw");

      expect(response.status).toBe(500);
      expect(logs[0]?.data?.causeMessage).toBe("primitive root cause");
      expect(logs[0]?.data?.causeStack).toBeUndefined();
    });

    it("logs the kind of a framework error thrown as a value, and of nothing else", async () => {
      const kindLoggedFor = async (thrown: unknown) => {
        const { logger, logs } = createTestLogger();
        const res = await createApp(logger, () => { throw thrown; }).request("/throw");
        expect(await res.json()).toMatchObject({ error: "internal-error" });
        return logs.map(({ data }) => data?.causeKind);
      };
      expect(await kindLoggedFor({ kind: "aborted", reason: "shutdown" })).toEqual(["aborted"]);
      expect(await kindLoggedFor({ kind: "cpr-0101011234" })).toEqual([undefined]);
      expect(await kindLoggedFor("out of paper")).toEqual([undefined]);
    });

    it("logs cause chain when present", async () => {
      const { logger, logs } = createTestLogger();
      const cause = new Error("root cause");
      const wrapped = new Error("wrapper", { cause });
      const app = createApp(logger, () => { throw wrapped; });

      await app.request("/throw");

      expect(logs[0]!.data?.causeMessage).toBe("root cause");
      expect(logs[0]!.data?.causeStack).toBeDefined();
    });
  });
});
