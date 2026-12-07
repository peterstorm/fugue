/**
 * FR-004: the inbound user bearer is never retained, registered or bound for a
 * run.
 *
 * These rows drive the real entry points a user-origin sync run passes through:
 *
 *   - `authenticateIdentity` (the supervisor's bearer authentication) builds a
 *     user identity that carries the initiator `sub` and `azp`, never the bearer
 *   - `planRunAuthority` plans that identity's app-only run as `user-app`: the
 *     initiator `sub` rides along as attribution only
 *   - the run-authority lifecycle's sync bracket hands the run one minting
 *     handle under `originOf` that authority; `createRunContextFactory` builds
 *     the context under it, and `createDagExecutor` mints every node through
 *     it, nothing the broker is handed holding the bearer
 *
 * At the framework seams, `InvocationOrigin` has no field beyond `kind`, `sub`
 * and `agentClientId`, and `ScopedCapabilityHandle` no key but capability
 * names, so no extra slot exists for a token. That is pinned at compile time
 * (the all-tests typecheck). That no string field holds the bearer is asserted
 * on values below: no string reachable in what a row built contains the bearer
 * or its payload segment. `stringsIn` defines reachable: every property, Map
 * entry and Set member; functions are opaque, and any other object fails the
 * row instead of passing unseen. A positive control shows the detector finds
 * a copy wherever one can sit.
 */

import { describe, expect, it } from "bun:test";
import { z } from "zod";
import { DAG_INPUT, createFetchNode, dagId, defineDag, ok, runId } from "@fuguejs/framework";
import type { Capability, CapabilityBroker, Invocation, InvocationOrigin, ScopedCapabilityHandle } from "@fuguejs/framework";
import { createInMemoryTokenStore } from "../adapters/token-store.js";
import { createDagExecutor, createRunContextFactory } from "../adapters/run-composition.js";
import { agentClientIdForDag, canonicalTeam, markSignatureVerified } from "../domain/auth.js";
import type { AgentClientId, AuthIdentity, RealmJwtClaims } from "../domain/auth.js";
import { parseCapabilityCatalog } from "../domain/capability-catalog.js";
import { durationOfSeconds } from "../domain/duration.js";
import { originOf, planRunAuthority, requirementsOf } from "../domain/run-authority.js";
import type { BrokeringNow, RunAuthority } from "../domain/run-authority-contract.js";
import { authenticateIdentity } from "../http/authenticate-identity.js";
import { fakeRedis, makeConfig } from "./fixtures/host-boot-fakes.js";
import { mappedHostInfra, mappedTestTenant, registeredMapDag } from "./fixtures/mapped-host.js";
import { DARK_ENTRA_LEG } from "./fixtures/delegation-fixtures.js";
import { admittedOf, handlesThrough, lifecycleFake } from "./fixtures/run-authority-fakes.js";

/** The bearer's payload segment: a copy of it alone (a decoded or re-encoded token) still carries the user's claims. */
const PAYLOAD_SEGMENT = "eyJzdWIiOiJ1c2VyLWZyMDA0In0";
/** A JWT-shaped bearer: three base64url segments. The fake verifier decides, never real crypto. */
const BEARER = `eyJhbGciOiJSUzI1NiJ9.${PAYLOAD_SEGMENT}.ZnIwMDQtc2lnbmF0dXJl`;
const ISSUER = "https://kc.example.com/realms/fugue-platform";
const AUDIENCE = "fugue-host";
const NOW_SECONDS = 1_700_000_000;
const DAG_ID = "fr004-dag";
const AGENT_CLIENT = "fugue-agent-fr004";
/** The realm's Entra principal claims: the user's object and tenant GUIDs, never a token. */
const ENTRA_OID = "6f1c1d2e-3b4a-4c5d-8e6f-7a8b9c0d1e2f";
const ENTRA_TID = "0a1b2c3d-4e5f-4061-8273-94a5b6c7d8e9";

const claims: RealmJwtClaims = {
  iss: ISSUER,
  aud: AUDIENCE,
  exp: NOW_SECONDS + 300,
  sub: "user-fr004",
  azp: "fugue-frontend",
  teams: [canonicalTeam("fr004-team")],
  entra_oid: ENTRA_OID,
  entra_tid: ENTRA_TID,
};

const authenticatedUser = async (): Promise<AuthIdentity> => {
  const identity = await authenticateIdentity(
    {
      adminToken: "admin-token-long-enough-for-fr004",
      tokenStore: createInMemoryTokenStore([]),
      realmJwt: {
        verify: async () => ok(markSignatureVerified(claims)),
        expectedIss: ISSUER,
        expectedAud: AUDIENCE,
        authorizeUserRun: () => true,
      },
      now: () => NOW_SECONDS,
    },
    `Bearer ${BEARER}`,
  );
  if (!identity.ok) throw new Error(`authentication failed: ${JSON.stringify(identity.error)}`);
  return identity.value;
};

/** The containers `stringsIn` can see all of: a plain object, an array, a Map, a Set. */
const isWalkable = (value: object): boolean => {
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === null || proto === Object.prototype || Array.isArray(value) || value instanceof Map || value instanceof Set;
};

/**
 * Every string reachable from `value`. It walks every own property of a plain
 * object or array, enumerable or not and symbol-keyed included (its string
 * keys count as strings too), every key and value of a Map, and every member
 * of a Set, and it visits each object once, so a cycle ends.
 *
 * Functions are opaque: a closure's captured variables cannot be read, so a
 * function is never walked. Any other object (a class instance, a Date, a
 * Promise) is refused with a thrown error rather than walked: its state may
 * sit in private `#fields` or internal slots no walk can see, and skipping it
 * would let an unwalkable container pass silently.
 */
const stringsIn = (value: unknown, seen: Set<object> = new Set()): readonly string[] => {
  if (typeof value === "string") return [value];
  if (value === null || typeof value !== "object" || seen.has(value)) return [];
  if (!isWalkable(value)) {
    throw new Error(`stringsIn cannot see inside a ${value.constructor?.name ?? "non-plain object"}; walk what it exposes instead`);
  }
  seen.add(value);
  const ownProperties = Reflect.ownKeys(value).flatMap((key): readonly unknown[] => [
    ...(typeof key === "string" ? [key] : []),
    Reflect.get(value, key),
  ]);
  const contents: readonly unknown[] =
    value instanceof Map ? [...value.keys(), ...value.values()] : value instanceof Set ? [...value] : [];
  return [...ownProperties, ...contents].flatMap((child) => stringsIn(child, seen));
};

/**
 * Every string reachable in `value` that holds the bearer or its payload
 * segment anywhere inside it: a `"Bearer <jwt>"` header value or a JSON copy
 * counts, not only the bare token.
 */
const bearerCopiesIn = (value: unknown): readonly string[] =>
  stringsIn(value).filter((s) => s.includes(BEARER) || s.includes(PAYLOAD_SEGMENT));

// The positive control: every `toEqual([])` below is only as strong as the
// detector, so the detector is shown to find a bearer wherever one can sit.
describe("FR-004: bearerCopiesIn finds every copy of the bearer", () => {
  const nonEnumerable: object = Object.defineProperty({}, "hidden", { value: `Bearer ${BEARER}`, enumerable: false });
  const cyclic: { self?: unknown; token: string } = { token: BEARER };
  cyclic.self = cyclic;
  const leaks: readonly (readonly [string, unknown])[] = [
    ["the bare token", { a: BEARER }],
    ["a Bearer header value", { a: `Bearer ${BEARER}` }],
    ["a JSON copy", { a: JSON.stringify({ t: BEARER }) }],
    ["the payload segment alone", { a: PAYLOAD_SEGMENT }],
    ["a nested array", { a: [["x", [BEARER]]] }],
    ["a Map value", { a: new Map([["k", BEARER]]) }],
    ["a Map key", { a: new Map([[BEARER, 1]]) }],
    ["a Set member", { a: new Set(["x", BEARER]) }],
    ["a non-enumerable property", { a: nonEnumerable }],
    ["a symbol-keyed property", { [Symbol("slot")]: BEARER }],
    ["a property key", { [BEARER]: true }],
    ["an object that holds itself", cyclic],
  ];

  for (const [where, value] of leaks) {
    it(`finds exactly one copy in ${where}`, () => {
      expect(bearerCopiesIn(value)).toHaveLength(1);
    });
  }

  it("finds none in a clean value of every walked shape", () => {
    const clean = {
      sub: "user-fr004",
      nested: [["eyJhbGciOiJSUzI1NiJ9"], { n: 1, f: () => BEARER }],
      map: new Map<unknown, unknown>([["k", "v"], [Symbol("s"), new Set(["x"])]]),
      none: null,
    };
    expect(bearerCopiesIn(clean)).toEqual([]);
  });

  it("refuses an object it cannot see inside, rather than passing it", () => {
    class Holder {
      readonly #token = BEARER;
      peek(): string {
        return this.#token;
      }
    }
    expect(() => bearerCopiesIn({ a: new Holder() })).toThrow("cannot see inside a Holder");
  });
});

const chainDag = defineDag({
  id: DAG_ID,
  nodes: {
    first: createFetchNode({ id: "first", inputSchema: z.number(), outputSchema: z.number(), fetch: async (n: number) => ok(n + 1) }),
    second: createFetchNode({ id: "second", inputSchema: z.number(), outputSchema: z.number(), fetch: async (n: number) => ok(n * 2) }),
  },
  edges: [
    { from: DAG_INPUT, to: "first" },
    { from: "first", to: "second" },
  ],
  outputNodeId: "second",
});

describe("FR-004: authentication retains no user bearer token", () => {
  it("authenticateIdentity's user identity carries the initiator sub and azp, and no string in it holds the bearer", async () => {
    const identity = await authenticatedUser();

    expect(identity.kind).toBe("user");
    expect(Object.keys(identity).sort()).toEqual(["azp", "canRunDag", "entra", "kind", "sub"]);
    expect(identity).toMatchObject({ sub: "user-fr004", azp: "fugue-frontend", entra: { oid: ENTRA_OID, tid: ENTRA_TID } });
    expect(bearerCopiesIn(identity)).toEqual([]);
  });
});

/** A brokered host's boot brokering: the chain DAG requires nothing, so its access is app-only and the Entra leg is never read. */
const BROKERING: BrokeringNow = (() => {
  const catalog = parseCapabilityCatalog({ "msgraph:users.read": { authority: "app", resource: "graph" } });
  if (!catalog.ok) throw new Error("catalog");
  return { kind: "brokered", catalog: catalog.value, entra: DARK_ENTRA_LEG };
})();

type UserAppAuthority = Extract<RunAuthority, { readonly kind: "user-app" }>;

/** Pass 1 of admission over the authenticated user and the app-only chain DAG: its decided user-app plan, or the test fails. */
const plannedAuthority = (identity: AuthIdentity, agentClientId: AgentClientId): UserAppAuthority => {
  if (identity.kind !== "user") throw new Error(`expected a user identity, got ${identity.kind}`);
  const planned = planRunAuthority({
    dagId: dagId(DAG_ID),
    identity,
    agent: { kind: "mapped", agentClientId },
    requirements: requirementsOf(chainDag),
    brokering: BROKERING,
    header: { kind: "absent" },
  });
  if (!planned.ok || planned.value.kind !== "decided" || planned.value.plan.kind !== "user-app") {
    throw new Error(`expected a decided user-app plan: ${JSON.stringify(planned)}`);
  }
  return planned.value.plan;
};

/**
 * The run-authority lifecycle whose capability authority hands each brokered
 * run one handle (minting-handle.matrix.test.ts's owner): a broker recording
 * every mint, under originOf the bound authority. A decided plan is never
 * established, so establish and reestablish are never reached.
 */
const recordingLifecycle = (mints: Invocation[]) => {
  const broker: CapabilityBroker = {
    mintFor: async (inv) => {
      mints.push(inv);
      return ok({});
    },
  };
  return lifecycleFake({ brokering: BROKERING, capabilityAuthority: handlesThrough(broker) });
};

describe("FR-004: a user-origin sync run binds no bearer token", () => {
  it("the user-app run's authority keeps the initiator sub as attribution only, and every mint sees only originOf it", async () => {
    const identity = await authenticatedUser();
    const config = makeConfig({ AGENT_CLIENT_MAP: JSON.stringify({ [DAG_ID]: AGENT_CLIENT }) });
    const agentClientId = agentClientIdForDag(config.AGENT_CLIENT_MAP, DAG_ID);
    if (agentClientId === undefined) throw new Error("the DAG is mapped");
    const plan = plannedAuthority(identity, agentClientId);
    expect(plan).toMatchObject({ agentClientId: AGENT_CLIENT, initiator: { realmSub: "user-fr004", entra: { oid: ENTRA_OID, tid: ENTRA_TID } } });

    const rid = runId("fr004-run");
    const registered = registeredMapDag(chainDag, "fr004-team");
    const admitted = admittedOf(registered, rid, plan);
    const createContext = createRunContextFactory(mappedHostInfra(fakeRedis().redis), mappedTestTenant("fr004-tenant"));
    const mints: Invocation[] = [];

    const answered = await recordingLifecycle(mints).withEstablishedAuthority(admitted, durationOfSeconds(60), async (run) => {
      const context = await createContext(registered, rid, new AbortController().signal, run.authority);
      const result = await createDagExecutor(config)<number, number>(chainDag, 1, context.ctx, run, context.meterMintedLlm);
      return { ending: { outcome: "completed" }, value: { context, run, result } };
    });
    if (!answered.ok) throw new Error(`the bracket refused: ${JSON.stringify(answered.error)}`);
    const { context, run, result } = answered.value;

    const attribution: InvocationOrigin = { kind: "user", sub: "user-fr004", agentClientId: AGENT_CLIENT };
    expect(originOf(plan)).toEqual(attribution);
    expect(context.authority).toBe(plan);
    expect(Object.keys(context)).not.toContain("origin");
    expect(run.kind === "brokered" ? run.minting.origin : undefined).toEqual(attribution);
    expect(result).toEqual(ok(4));
    expect(mints.map((inv) => String(inv.nodeId)).sort()).toEqual(["first", "second"]);
    for (const inv of mints) {
      expect(inv.origin).toEqual(attribution);
      expect(inv.runId).toBe(rid);
      expect(bearerCopiesIn(inv)).toEqual([]);
    }
    expect(bearerCopiesIn([plan, run.authority, run.kind === "brokered" ? run.minting.origin : undefined])).toEqual([]);
  });
});

// ── FR-004 at the framework seams: pinned at compile time ────────────────────

/** `true` exactly when A and B are the same type; assigning `true` to it compiles only then. */
type Exact<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;

/** An agent origin is its kind and client id, nothing else. */
export const AGENT_ORIGIN_KEYS: Exact<keyof Extract<InvocationOrigin, { readonly kind: "agent" }>, "kind" | "agentClientId"> = true;
/** A user origin adds only the initiator's sub. */
export const USER_ORIGIN_KEYS: Exact<keyof Extract<InvocationOrigin, { readonly kind: "user" }>, "kind" | "sub" | "agentClientId"> = true;
/**
 * Every non-kind origin field is a plain string, so none holds a token object.
 * That no string field holds the bearer is asserted on values above.
 */
export const ORIGIN_FIELDS_ARE_STRINGS: Exact<
  Extract<InvocationOrigin, { readonly kind: "user" }>["sub" | "agentClientId"] | Extract<InvocationOrigin, { readonly kind: "agent" }>["agentClientId"],
  string
> = true;
/** A scoped handle is keyed by capability names alone: no bearer or other non-capability key. */
export const HANDLE_KEYS: Exact<keyof ScopedCapabilityHandle, Capability> = true;
