/**
 * Unit tests for node-context-factory.ts — base context wiring: capabilities,
 * tenant namespacing, prompt precedence, and observability.
 */
import { describe, expect, it } from "bun:test";
import {
  createHttpCapability,
  systemClock,
  RecordingObserver,
  otelTracer,
  piiScrubber,
  mapIndex,
} from "@fuguejs/framework";
import type { SharedInfra } from "../ports.js";
import type { RegisteredDag } from "../domain/registry.js";
import { createNodeContextForDag } from "../adapters/node-context-factory.js";
import { buildCacheKey } from "../domain/cache-keys.js";
import { collectLogs } from "../adapters/__tests__/fixtures/log-capture.js";
import { mkTenant } from "./fixtures/host-boot-fakes.js";
import { markTeam } from "../domain/auth.js";
import {
  baseSharedInfra,
  checkpointerOf,
  createMockRedis,
  createTestContext,
  makeDag,
  testDagId,
  testNodeId,
  testRunId,
  testTenant,
} from "./_node-context-fixtures.js";

describe("createNodeContextForDag — node outputs", () => {
  it("wires no per-node writer, so an output is never stored where nothing reads it", async () => {
    const { ctx } = await createNodeContextForDag(
      baseSharedInfra(), makeDag(), testRunId, new AbortController().signal,
    );
    expect(ctx.checkpointWriter).toBeNull();
  });
});

// ── Built-in http capability wiring (ADR-0051) ──────────────────────────────

describe("createNodeContextForDag — built-in http capability", () => {
  // Regression guard: main.ts wires `createHttpCapability()` into
  // `sharedInfra.capabilities`. If that wiring is dropped, `ctx.http` is null
  // and any `requires: ["http"]` DAG fails the boot-time capability check.
  it("surfaces a usable http client when the handle is wired into capabilities", async () => {
    const shared = baseSharedInfra([createHttpCapability()]);
    const { ctx } = await createTestContext({ shared });

    expect(ctx.http).not.toBeNull();
    // The presence check `ctx.http != null` is exactly what
    // `validateCapabilities` gates a `requires: ["http"]` node on.
    expect(typeof ctx.http?.get).toBe("function");
    expect(typeof ctx.http?.post).toBe("function");
  });

  it("leaves http null when no http handle is wired (documents the gap the wiring closes)", async () => {
    const shared = baseSharedInfra([]);
    const { ctx } = await createTestContext({ shared });

    expect(ctx.http).toBeNull();
  });

  // Regression guard: main.ts wires `{ name: "clock", client: systemClock }`
  // into `sharedInfra.capabilities`. If that wiring is dropped, `ctx.clock` is
  // null and any `requires: ["clock"]` DAG (e.g. golden example 09) fails the
  // boot-time capability check — exactly the gap the prior pass left when it
  // migrated the clock from a factory seam to a capability without host wiring.
  it("surfaces a usable clock when the handle is wired into capabilities", async () => {
    const shared = baseSharedInfra([{ name: "clock", client: systemClock }]);
    const { ctx } = await createTestContext({ shared });

    expect(ctx.clock).not.toBeNull();
    // The presence check `ctx.clock != null` is what `validateCapabilities`
    // gates a `requires: ["clock"]` node on.
    expect(typeof ctx.clock?.now).toBe("function");
    expect(ctx.clock?.now()).toBeInstanceOf(Date);
  });

  it("leaves clock null when no clock handle is wired (documents the gap the wiring closes)", async () => {
    const shared = baseSharedInfra([]);
    const { ctx } = await createTestContext({ shared });

    expect(ctx.clock).toBeNull();
  });

  // Regression guard for round-24 C3, and the one that would have caught it at
  // the time. `createMapNode` declares `requires: ["checkpointer"]`
  // unconditionally, so a host that does not wire the capability refuses EVERY
  // DAG containing a map node at the boot-time capability gate — the feature
  // shipped unreachable from the only runtime that runs DAGs in production.
  //
  // Unlike `http`/`clock`, this one CANNOT come from `sharedInfra.capabilities`:
  // its key namespace is `fugue:<tenant>:<dagId>:<runId>:…` and none of the
  // three are known until the run is, so the factory builds it per run.
  it("surfaces a readable checkpointer, wired per run rather than from boot capabilities", async () => {
    const shared = baseSharedInfra([]);
    const { ctx } = await createTestContext({ shared });

    // The presence check `ctx.checkpointer != null` is exactly what
    // `validateCapabilities` gates a `requires: ["checkpointer"]` node on.
    expect(checkpointerOf(ctx) ?? null).not.toBeNull();
    expect(typeof checkpointerOf(ctx)?.load).toBe("function");
    expect(typeof checkpointerOf(ctx)?.saveNode).toBe("function");
    expect(typeof checkpointerOf(ctx)?.setMeta).toBe("function");
  });

  it("round-trips one fan index through the wired checkpointer, under the tenant prefix", async () => {
    const { redis, calls } = createMockRedis();
    const shared = { ...baseSharedInfra([]), redis };
    const { ctx } = await createTestContext({ shared });
    const checkpointer = checkpointerOf(ctx);
    if (checkpointer == null) throw new Error("expected a wired checkpointer");

    expect((await checkpointer.setMeta(testRunId, {
      dagId: testDagId,
      startedAt: new Date("2026-01-01T00:00:00.000Z"),
      nodeCount: 1,
    })).ok).toBe(true);
    expect((await checkpointer.saveNode(
      testRunId,
      { nodeId: testNodeId, output: { v: 7 }, completedAt: new Date("2026-01-01T00:00:01.000Z") },
      { index: mapIndex(3) },
    )).ok).toBe(true);

    const loaded = await checkpointer.load(testRunId);
    if (!loaded.ok || loaded.value === null) throw new Error("expected a loaded run state");
    expect(Object.values(loaded.value.nodes)[0]?.output).toEqual({ v: 7 });
    // Every key it reached for is tenant-scoped — the invariant a global
    // `chkpt:<runId>` backend would break (AD-4 / US2 / SC-001).
    for (const call of calls) {
      expect(call.key.startsWith(`fugue:${testTenant}:`)).toBe(true);
    }
  });

  // The SAFE branch, stated as behavior rather than left to inference: a port
  // that cannot back a checkpointer yields no capability at all, so the gate
  // refuses the run before any node executes instead of a TypeError mid-fan.
  it("wires no checkpointer when the Redis port lacks hash primitives, and says so", async () => {
    const { redis } = createMockRedis();
    const { hGetAll: _hGetAll, hSet: _hSet, ...hashless } = redis;
    const { logger, logs } = collectLogs();
    const shared = { ...baseSharedInfra([]), redis: hashless, logger };
    const { ctx } = await createTestContext({ shared });

    // `undefined`, not `null`: a custom (registry-augmented) capability that was
    // never wired is simply an absent property, where an unwired BUILT-IN is an
    // explicit null. `validateCapabilities` gates on `== null`, which is exactly
    // why it covers both — so the assertion is written the way the gate reads it
    // rather than pinning one of the two spellings.
    expect(checkpointerOf(ctx) ?? null).toBeNull();
    expect(logs.some((l) =>
      l.level === "warn" && l.msg.includes("checkpointer capability unavailable"))).toBe(true);
  });
});

// ── Fail-closed tenant derivation (SECURITY: AD-4 / US2 / SC-001) ────────────
//
// createNodeContextForDag derives the tenant for EVERY Redis key from the DAG's
// owning `team` via the canonical `tenantId` smart constructor. A team that is
// not a valid tenant id (contains `:`, a glob metacharacter, or is over 64
// chars) would, if interpolated unchecked, ESCAPE the `fugue:<tenant>:` prefix
// and defeat the per-tenant Redis ACL. The factory REFUSES (throws) rather than
// emit an unscoped key — this is THE production seam that prevents an
// ACL-escaping key, so it must stay fail-closed.

describe("createNodeContextForDag — fail-closed tenant derivation (AD-4 / US2 / SC-001)", () => {
  it("REFUSES (throws) when the DAG's owning team contains a colon — never emits a key that escapes the tenant prefix", async () => {
    // A team with a `:` cannot be a TenantId (`:` is the key-segment delimiter);
    // interpolating it unchecked would forge a sibling namespace
    // (`fugue:evil:ns:...`). The factory must throw before any key is built.
    const evilTeamDag: RegisteredDag = { ...makeDag(), team: markTeam("evil:ns") };
    const promise = createNodeContextForDag(
      baseSharedInfra(),
      evilTeamDag,
      testRunId,
      new AbortController().signal,
    );
    await expect(promise).rejects.toThrow(/invalid owning team/i);
  });
});

// ── Routed-tenant key namespacing (ADR-0067 / SC-001) ───────────────────────
//
// When the supervisor threads the resolved `Tenant.id` as `routedTenant`, it —
// NOT the DAG's owning `team` — is the authoritative tenant axis for EVERY Redis
// key the context produces, so cache/checkpoint keys share the SAME
// `fugue:<tenant>:` namespace as the token / HITL / run-lock stores (`host.ts`).
// A tenant whose `id` differs from a DAG's `team` must NOT split its keys across
// two namespaces. The `dag.team` derivation remains as a fallback for the
// single-tenant entrypoint that omits `routedTenant`.

describe("createNodeContextForDag — routed-tenant key namespacing (ADR-0067 / SC-001)", () => {
  const sharedWithStore = (store: Map<string, string>): SharedInfra => ({
    ...baseSharedInfra(),
    redis: createMockRedis(store).redis,
  });

  it("namespaces cache keys under `routedTenant` — never the DAG's owning team (id != team)", async () => {
    // DAG owned by team "eng"; worker routed for tenant "acme-prod" (id != team).
    const store = new Map<string, string>();
    const routed = mkTenant("acme-prod");
    const dag = makeDag(); // team: "eng"
    const { ctx } = await createNodeContextForDag(
      sharedWithStore(store),
      dag,
      testRunId,
      new AbortController().signal,
      { routedTenant: routed },
    );

    if (ctx.cache === null) throw new Error("expected a wired cache");
    const writeResult = await ctx.cache.set("k", { v: 1 });
    expect(writeResult.ok).toBe(true);

    // The exact key is under the routed tenant; nothing leaks under the team.
    expect(store.has(buildCacheKey(routed, dag.id, "k"))).toBe(true);
    expect([...store.keys()].every((key) => key.startsWith(`fugue:${routed}:`))).toBe(true);
    expect([...store.keys()].some((key) => key.startsWith("fugue:eng:"))).toBe(false);
  });

  it("keeps the idempotency keys of tenants that share a DAG apart, and a run's own the same on resume", async () => {
    const namespaceFor = async (tenant: string) =>
      (await createNodeContextForDag(
        baseSharedInfra(),
        makeDag(),
        testRunId,
        new AbortController().signal,
        { routedTenant: mkTenant(tenant) },
      )).ctx.idempotencyNamespace;

    expect(await namespaceFor("acme-prod")).toBe("acme-prod");
    expect(await namespaceFor("acme-prod")).toBe(await namespaceFor("acme-prod"));
    expect(await namespaceFor("globex")).not.toBe(await namespaceFor("acme-prod"));
  });

  it("falls back to the `dag.team` derivation when `routedTenant` is omitted (single-tenant path)", async () => {
    const store = new Map<string, string>();
    const dag = makeDag(); // team: "eng"
    const { ctx } = await createNodeContextForDag(
      sharedWithStore(store),
      dag,
      testRunId,
      new AbortController().signal,
    );

    if (ctx.cache === null) throw new Error("expected a wired cache");
    await ctx.cache.set("k", { v: 1 });
    expect([...store.keys()].some((key) => key.startsWith("fugue:eng:"))).toBe(true);
  });
});


describe("createNodeContextForDag — prompt precedence", () => {
  const sharedPrompts = { get: (name: string) => (name === "greet" ? "SHARED greet" : null) };

  const dagWithPrompts = (entries: ReadonlyArray<readonly [string, string]>): RegisteredDag => ({
    ...makeDag(),
    prompts: new Map(entries),
  });

  const promptsOf = async (dag: RegisteredDag, shared: SharedInfra) => {
    const { ctx } = await createNodeContextForDag(
      shared, dag, testRunId, new AbortController().signal,
    );
    if (ctx.prompts === null) throw new Error("expected a prompt accessor");
    return ctx.prompts;
  };

  it("serves the DAG's own prompt over a host-level one of the same name", async () => {
    const prompts = await promptsOf(
      dagWithPrompts([["greet", "DAG greet"]]),
      { ...baseSharedInfra(), prompts: sharedPrompts },
    );

    expect(prompts.get("greet")).toBe("DAG greet");
  });

  it("does NOT fall through to host prompts for a name the DAG omits", async () => {
    // Precedence is per-SOURCE, not per-name: a DAG that ships prompts owns the
    // whole namespace, so a host template cannot leak into it under a new name.
    const prompts = await promptsOf(
      dagWithPrompts([["greet", "DAG greet"]]),
      { ...baseSharedInfra(), prompts: sharedPrompts },
    );

    expect(prompts.get("farewell")).toBeNull();
  });

  it("falls back to host-level prompts when the DAG ships none", async () => {
    const prompts = await promptsOf(
      makeDag(),
      { ...baseSharedInfra(), prompts: sharedPrompts },
    );

    expect(prompts.get("greet")).toBe("SHARED greet");
    expect(prompts.get("missing")).toBeNull();
  });

  it("serves an empty accessor when neither the DAG nor the host has prompts", async () => {
    const prompts = await promptsOf(makeDag(), baseSharedInfra());

    expect(prompts.get("greet")).toBeNull();
  });
});

describe("createNodeContextForDag — observability", () => {
  it("hands every run the host's tracer, domain-event observer and content filter", async () => {
    const observer = new RecordingObserver();
    const shared: SharedInfra = { ...baseSharedInfra(), tracer: otelTracer, observer, contentFilter: piiScrubber };

    const { ctx } = await createTestContext({ shared });

    expect(ctx.tracer).toBe(otelTracer);
    expect(ctx.observer).toBe(observer);
    expect(ctx.contentFilter).toBe(piiScrubber);
  });
});
