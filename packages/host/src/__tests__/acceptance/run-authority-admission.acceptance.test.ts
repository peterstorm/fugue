/**
 * CT-1 acceptance — Run-start authority admission.
 *
 * Every submission enters at proxyToWorker, crosses an in-process UDS
 * transport into a worker app that verifies the signed tenant header and mounts
 * createAuthMiddleware then createRunDagHandler in createRouter's order, and is
 * admitted by the wiring's admitRunAuthority. The world (acceptance-world.ts)
 * composes composeRunAuthorityWiring over fake transports only
 * (identity-transports.ts): nothing in admission is stubbed, no AuthIdentity, plan
 * or authority is hand-built. createContext, executeDag and hitl.startRun are
 * recording observation points (CT-3 and CT-4 decide what follows admission);
 * refusals serialize through errorResponse.
 *
 * Supported domain (each row is a testcase below):
 *
 *   identity   | DAG needs               | Entra user token          | outcome
 *   -----------+-------------------------+---------------------------+-------------------------------------------
 *   admin/team | no brokered capability  | none                      | admitted agent
 *   admin/team | app capabilities        | none                      | admitted agent
 *   user       | app capabilities        | none                      | admitted user-app {initiator}
 *   user       | delegated capability    | valid, bound              | admitted user-delegated (pending on HITL)
 *   any        | unknown catalog key     | any                       | 503 capability-unknown (outranks all)
 *   any        | unmapped agent client   | any                       | 503 agent-client-unmapped
 *   admin/team | delegated capability    | any                       | 403 delegated-capability-requires-user
 *   user       | app capabilities only   | present                   | 400 delegated-token-unexpected
 *   user       | delegated, leg dark     | any                       | 503 delegation-unconfigured {missing}
 *   user       | delegated capability    | none                      | 401 delegated-token-required {audience}
 *   user       | delegated capability    | malformed / failing check | 401 delegated-token-invalid {reason}
 *   user       | delegated capability    | valid, other oid or tid   | 403 identity-binding-mismatch {field}
 *   admin/team | unbrokered host         | none                      | admitted unbrokered, exactly as before
 *
 * Unsupported (refused before admission, unchanged by this contract): no or a
 * non-Bearer Authorization (401), an unknown team token (401), a team token on
 * another team's DAG (403 forbidden), a forged X-Fugue-Tenant (never reaches
 * the worker).
 */

import { beforeAll, describe, expect, test } from "bun:test";
import { match } from "ts-pattern";
import { nodeId as makeNodeId } from "@fuguejs/framework";
import { parseEntraClientId } from "../../domain/entra-guid.js";
import { canonicalTeam, formatToken, parseAgentClientId } from "../../domain/auth.js";
import { createRedisTokenStore, tokenStoreRedisOf } from "../../adapters/token-store.js";
import { UNKEYED_POSTURE } from "../../domain/token-digest.js";
import { TENANT_HEADER_NAME, signTenantHeader } from "../../domain/tenant-header.js";
import type { AdmittedRun, RunAuthority, RunAuthorityRefusal } from "../../domain/run-authority-contract.js";
import { assertNoCredentialMaterial, capturedSurfaces } from "./support/credential-sentinel.js";
import { parseOrFail, unwrap } from "./support/parse.js";
import { refusalStatusOf, runAuthorityRefusedSchema } from "./support/hitl-wire-schemas.js";
import type { ServedRefusal } from "./support/hitl-wire-schemas.js";
import { loadRunPathSeams } from "./support/run-path-seams.js";
import {
  ACCEPTANCE_INITIATOR,
  ADMIN_TOKEN,
  AGENT_CLIENT,
  AGENT_ENTRA_ID,
  ALLOWED_CLIENT,
  BLUEPRINT,
  DELEGATED_HEADER,
  FOREIGN_TENANT,
  INVALID_ENTRA_TOKEN_CASES,
  MAIL_SEND,
  SUPERVISOR_HMAC_KEY,
  TEAM_A,
  TENANT_ID,
  UNLISTED_CLIENT,
  acceptanceDag,
  createAcceptanceSigners,
  createAcceptanceWorld,
  identityDeploymentOf,
  nowSec,
} from "./support/acceptance-world.js";
import type {
  AcceptanceSigners,
  AcceptanceWorld,
  DeploymentShape,
  Submission as WorldSubmission,
  Submitted,
} from "./support/acceptance-world.js";

// ── Deployment constants ─────────────────────────────────────────────────────

const OTHER_OID = "1b2c3d4e-5f6a-4b7c-8d9e-0f1a2b3c4d5e";
/** The blueprint as the delegated-token-required refusal names it: its audience, parsed as an Entra client id. */
const BLUEPRINT_CLIENT_ID = unwrap(parseEntraClientId(BLUEPRINT), "the blueprint client id");
/** The deployment's agent and allowed caller, parsed into the brands an admitted run carries them as. */
const AGENT_CLIENT_ID = unwrap(parseAgentClientId(AGENT_CLIENT), "the agent client id");
const ALLOWED_CLIENT_ID = unwrap(parseEntraClientId(ALLOWED_CLIENT), "the allowed client id");
const TEAM_B = canonicalTeam("team-b");

const CALENDAR_READ = "msgraph:calendar.read";
const FILES_WRITE = "msgraph:files.write";
const FILES_SHARE = "msgraph:files.share";

/** The parsed test catalog (OOS-004): msgraph:files.write is deliberately absent, so it is unknown. */
const TEST_CATALOG = {
  [MAIL_SEND]: { authority: "app", resource: "graph" },
  [CALENDAR_READ]: { authority: "delegated", resource: "graph", permissions: ["User.Read"] },
} as const;

// ── DAGs ─────────────────────────────────────────────────────────────────────

const DAGS = {
  plain: acceptanceDag("plain-dag", TEAM_A, [{ id: "echo", requires: [] }]),
  app: acceptanceDag("app-dag", TEAM_A, [{ id: "send", requires: [MAIL_SEND] }]),
  delegated: acceptanceDag("delegated-dag", TEAM_A, [
    { id: "send", requires: [MAIL_SEND] },
    { id: "read", requires: [CALENDAR_READ] },
  ]),
  unknown: acceptanceDag("unknown-dag", TEAM_A, [
    { id: "write", requires: [FILES_WRITE] },
    { id: "read", requires: [CALENDAR_READ] },
    { id: "share", requires: [FILES_SHARE] },
  ]),
  hitlApp: acceptanceDag("hitl-app-dag", TEAM_A, [{ id: "send", requires: [MAIL_SEND], humanReview: true }]),
  hitlDelegated: acceptanceDag("hitl-delegated-dag", TEAM_A, [
    { id: "read", requires: [CALENDAR_READ], humanReview: true },
  ]),
  unmapped: acceptanceDag("unmapped-dag", TEAM_A, [{ id: "send", requires: [MAIL_SEND] }]),
  unmappedDelegated: acceptanceDag("unmapped-delegated-dag", TEAM_A, [{ id: "read", requires: [CALENDAR_READ] }]),
  teamB: acceptanceDag("team-b-dag", TEAM_B, [{ id: "echo", requires: [] }]),
} as const;

type DagKey = keyof typeof DAGS;

const MAPPED_DAGS: readonly DagKey[] = ["plain", "app", "delegated", "unknown", "hitlApp", "hitlDelegated", "teamB"];

// ── Signers (module-level: key generation is not under test) ─────────────────

let signers: AcceptanceSigners;

beforeAll(async () => {
  signers = await createAcceptanceSigners();
});

// ── World ────────────────────────────────────────────────────────────────────

type WorldOptions = Pick<DeploymentShape, "brokered" | "delegation">;
type World = AcceptanceWorld<DagKey, "teamA" | "teamB">;
type Submission = WorldSubmission<DagKey>;

const buildWorld = async (options: WorldOptions = {}): Promise<World> =>
  createAcceptanceWorld({
    seams: await loadRunPathSeams(),
    signers,
    dags: DAGS,
    catalog: TEST_CATALOG,
    deployment: identityDeploymentOf({ ...options, mappedDags: MAPPED_DAGS.map((k) => DAGS[k].id) }),
    variant: { kind: "behaviour", teams: { teamA: TEAM_A, teamB: TEAM_B } },
  });

// ── Assertions ───────────────────────────────────────────────────────────────

// The refused body and the status-by-refusal table are CT-1's and CT-3's one
// parse point (support/hitl-wire-schemas.ts: runAuthorityRefusedSchema,
// RUN_AUTHORITY_REFUSAL_STATUS, refusalStatusOf).

/** The refusal a refused submission served, parsed (never cast) through the run-authority-refused body. */
const refusalOf = (submitted: Submitted): ServedRefusal =>
  parseOrFail(runAuthorityRefusedSchema, submitted.json, "the refused submission").details.refusal;

const bearer = (token: string): string => `Bearer ${token}`;

/** A refused submission: the status the table gives, errorResponse's body with the typed refusal, and nothing past admission. */
const expectRefused = (world: World, submitted: Submitted, refusal: RunAuthorityRefusal, dag: DagKey): void => {
  expect(submitted.status).toBe(refusalStatusOf(refusal));
  expect(submitted.json.ok).toBe(false);
  expect(submitted.json.error).toBe("run-authority-refused");
  expect(typeof submitted.json.message).toBe("string");
  expect(submitted.json.dagId).toBe(DAGS[dag].id);
  expect(submitted.json.details).toEqual({ refusal });
  expectNothingPastAdmission(world);
};

/** Admission refusals happen before the HITL fork, concurrency and any token egress (FR-006, AS-010, AS-023). */
const expectNothingPastAdmission = (world: World): void => {
  expect(world.observed.hitlStarts).toHaveLength(0);
  expect(world.observed.concurrencyWrites).toBe(0);
  expect(world.observed.contexts).toHaveLength(0);
  expect(world.observed.executions).toHaveLength(0);
  expect(world.fakes.tokenEgress()).toBe(0);
  expect(world.fakes.onBehalfOfExchanges()).toHaveLength(0);
};

/** A statically refused token-carrying submission never reaches the signing keys. */
const expectNoJwksRequest = (world: World): void => {
  expect(world.fakes.requests.entraJwks).toHaveLength(0);
};

/** The authority the run's one execution ran under, after exactly one context was built for the run. */
const onlyExecutedAuthority = (world: World): RunAuthority => {
  expect(world.observed.contexts).toHaveLength(1);
  expect(world.observed.executions).toHaveLength(1);
  const [run] = world.observed.executions;
  if (run === undefined) throw new Error("the run was never executed");
  return run.authority;
};

/** The admitted run the route's one hitl.startRun was handed. */
const onlyHitlStart = (world: World): AdmittedRun => {
  expect(world.observed.hitlStarts).toHaveLength(1);
  const [started] = world.observed.hitlStarts;
  if (started === undefined) throw new Error("no HITL run was started");
  return started.admitted;
};

type Tagged = { readonly kind: string };

const hasKind = <T extends Tagged, K extends T["kind"]>(value: T, kind: K): value is Extract<T, { readonly kind: K }> => value.kind === kind;

/** `value` narrowed to its `kind` variant; any other variant fails the testcase, naming both. */
const variantOf = <T extends Tagged, K extends T["kind"]>(value: T, kind: K): Extract<T, { readonly kind: K }> => {
  if (!hasKind(value, kind)) throw new Error(`expected a ${kind}, got a ${value.kind}`);
  return value;
};

// ── Admitted ─────────────────────────────────────────────────────────────────

describe("CT-1 admitted submissions", () => {
  test("FR-018: an admin run of an app DAG is admitted as the DAG's agent", async () => {
    const world = await buildWorld();
    const res = await world.submit({ dag: "app", authorization: bearer(ADMIN_TOKEN) });
    expect(res.status).toBe(200);
    const authority = variantOf(onlyExecutedAuthority(world), "agent");
    expect(authority.agentClientId).toBe(AGENT_CLIENT_ID);
    expect(world.observed.executions).toHaveLength(1);
  });

  test("FR-018: a team-token run of its own app DAG is admitted as the DAG's agent", async () => {
    const world = await buildWorld();
    const res = await world.submit({ dag: "app", authorization: bearer(world.teamTokens.teamA) });
    expect(res.status).toBe(200);
    expect(onlyExecutedAuthority(world)).toMatchObject({ kind: "agent", agentClientId: AGENT_CLIENT });
  });

  test("ADR-0113: a team token is stored only under the keyed digest, and authenticates through it", async () => {
    const world = await buildWorld();
    const tokenKeys = world.storage.entries(`fugue:${TENANT_ID}:tokens:`).map((e) => e.key);
    expect(tokenKeys).toHaveLength(2);
    for (const key of tokenKeys) expect(key).toStartWith(`fugue:${TENANT_ID}:tokens:hmac-sha256:acceptance-1:`);
    const res = await world.submit({ dag: "app", authorization: bearer(world.teamTokens.teamA) });
    expect(res.status).toBe(200);
  });

  test("ADR-0113: a team token stored before the keyring authenticates, and its use moves it to the keyed digest", async () => {
    const world = await buildWorld();
    const tokensPrefix = `fugue:${TENANT_ID}:tokens:`;
    // team-a's token as a host without a keyring stored it: SHA-256 only.
    const redis = tokenStoreRedisOf(world.storage.redis);
    unwrap(await createRedisTokenStore(redis, TENANT_ID, UNKEYED_POSTURE).revoke(TEAM_A), "revoke");
    const legacy = formatToken(crypto.getRandomValues(new Uint8Array(32)));
    unwrap(await createRedisTokenStore(redis, TENANT_ID, UNKEYED_POSTURE).store(TEAM_A, legacy, { team: TEAM_A, label: "legacy", createdAt: 0 }), "legacy store");
    const legacyKeys = () => world.storage.entries(tokensPrefix).filter((e) => !e.key.startsWith(`${tokensPrefix}hmac-sha256:`));
    expect(legacyKeys()).toHaveLength(1);

    const res = await world.submit({ dag: "app", authorization: bearer(legacy) });

    expect(res.status).toBe(200);
    expect(onlyExecutedAuthority(world)).toMatchObject({ kind: "agent", agentClientId: AGENT_CLIENT });
    expect(legacyKeys()).toEqual([]);
    expect(world.storage.entries(tokensPrefix)).toHaveLength(2);
  });

  test("FR-018: an admin run of a DAG with no brokered capability is admitted as the DAG's agent", async () => {
    const world = await buildWorld();
    const res = await world.submit({ dag: "plain", authorization: bearer(ADMIN_TOKEN) });
    expect(res.status).toBe(200);
    expect(onlyExecutedAuthority(world)).toMatchObject({ kind: "agent", agentClientId: AGENT_CLIENT });
  });

  test("FR-007: a user run needing only app capabilities is admitted user-app carrying its initiator, with no Entra token", async () => {
    const world = await buildWorld();
    const res = await world.submit({ dag: "app", authorization: bearer(await world.realmUserToken()) });
    expect(res.status).toBe(200);
    const authority = variantOf(onlyExecutedAuthority(world), "user-app");
    expect(authority.agentClientId).toBe(AGENT_CLIENT_ID);
    expect(authority.initiator).toEqual(ACCEPTANCE_INITIATOR);
    expect(world.fakes.requests.entraJwks).toHaveLength(0);
  });

  test("FR-007: a user HITL run needing only app capabilities reaches startRun with a user-app plan", async () => {
    const world = await buildWorld();
    const res = await world.submit({ dag: "hitlApp", authorization: bearer(await world.realmUserToken()) });
    expect(res.status).toBe(202);
    const admitted = onlyHitlStart(world);
    expect(admitted.dagId).toBe(DAGS.hitlApp.id);
    expect(admitted.ownerTeam).toBe(TEAM_A);
    const plan = variantOf(admitted.plan, "user-app");
    expect(plan.agentClientId).toBe(AGENT_CLIENT_ID);
    expect(plan.initiator).toEqual(ACCEPTANCE_INITIATOR);
    expect(world.observed.concurrencyWrites).toBe(0);
  });

  test("FR-007: a user HITL run with a verified, bound Entra token reaches startRun with a user-delegated-pending plan", async () => {
    const world = await buildWorld();
    const entraToken = await world.entraUserToken();
    const res = await world.submit({
      dag: "hitlDelegated",
      authorization: bearer(await world.realmUserToken()),
      delegated: bearer(entraToken),
    });
    expect(res.status).toBe(202);
    const plan = variantOf(onlyHitlStart(world).plan, "user-delegated-pending");
    expect(plan.agentClientId).toBe(AGENT_CLIENT_ID);
    expect(plan.initiator).toEqual(ACCEPTANCE_INITIATOR);
    const access = plan.access;
    expect(access.kind).toBe("delegating");
    expect([...access.delegated.keys()]).toEqual([CALENDAR_READ]);
    const { grant } = plan;
    expect(JSON.stringify(grant.token)).toBe('"[redacted]"');
    expect(String(grant.token)).toBe("[redacted]");
    expect(grant.claims.principal).toEqual(ACCEPTANCE_INITIATOR.entra);
    expect(grant.claims.client).toBe(ALLOWED_CLIENT_ID);
    // Establishment is startRun's bracket (CT-3): admission makes no on-behalf-of exchange.
    expect(world.fakes.onBehalfOfExchanges()).toHaveLength(0);
    expect(world.observed.concurrencyWrites).toBe(0);
  });

  test("FR-007: a user sync run with a verified, bound Entra token runs under a user-delegated authority", async () => {
    const world = await buildWorld();
    const res = await world.submit({
      dag: "delegated",
      authorization: bearer(await world.realmUserToken()),
      delegated: bearer(await world.entraUserToken()),
    });
    expect(res.status).toBe(200);
    const authority = variantOf(onlyExecutedAuthority(world), "user-delegated");
    expect(authority.agentClientId).toBe(AGENT_CLIENT_ID);
    expect(authority.initiator).toEqual(ACCEPTANCE_INITIATOR);
  });

  test("FR-036: the delegated header crosses proxyToWorker byte-identical and the submission is admitted", async () => {
    const world = await buildWorld();
    const presented = bearer(await world.entraUserToken());
    const res = await world.submit({
      dag: "hitlDelegated",
      authorization: bearer(await world.realmUserToken()),
      delegated: presented,
    });
    expect(res.status).toBe(202);
    expect(world.uds.exchanges).toHaveLength(1);
    expect(world.uds.exchanges[0]?.headers[DELEGATED_HEADER.toLowerCase()]).toBe(presented);
    expect(onlyHitlStart(world).plan).toMatchObject({ kind: "user-delegated-pending" });
  });
});

// ── Refused ──────────────────────────────────────────────────────────────────

describe("CT-1 refusals", () => {
  test("FR-006: an unknown brokered-namespace capability is refused capability-unknown naming every such node, ahead of every other refusal", async () => {
    const world = await buildWorld();
    const user = await world.submit({ dag: "unknown", authorization: bearer(await world.realmUserToken()) });
    expectRefused(
      world,
      user,
      {
        kind: "capability-unknown",
        capabilities: [
          { nodeId: makeNodeId("write"), capability: FILES_WRITE },
          { nodeId: makeNodeId("share"), capability: FILES_SHARE },
        ],
      },
      "unknown",
    );
    const admin = await world.submit({ dag: "unknown", authorization: bearer(ADMIN_TOKEN) });
    expect(admin.status).toBe(503);
    expect(refusalOf(admin).kind).toBe("capability-unknown");
    expectNothingPastAdmission(world);
  });

  test("FR-006: a run of a DAG with no agent client mapping is refused agent-client-unmapped", async () => {
    const world = await buildWorld();
    const res = await world.submit({ dag: "unmapped", authorization: bearer(ADMIN_TOKEN) });
    expectRefused(world, res, { kind: "agent-client-unmapped", dagId: DAGS.unmapped.id }, "unmapped");
  });

  test("AS-010: an admin run requiring a delegated capability is refused naming the node and capability, before any slot or egress", async () => {
    const world = await buildWorld();
    const res = await world.submit({ dag: "delegated", authorization: bearer(ADMIN_TOKEN) });
    expectRefused(
      world,
      res,
      { kind: "delegated-capability-requires-user", nodeId: makeNodeId("read"), capability: CALENDAR_READ },
      "delegated",
    );
    expectNoJwksRequest(world);
  });

  test("AS-010: a team-token run requiring a delegated capability is refused, also when it carries an Entra token, with zero JWKS requests", async () => {
    const world = await buildWorld();
    const res = await world.submit({
      dag: "delegated",
      authorization: bearer(world.teamTokens.teamA),
      delegated: bearer(await world.entraUserToken()),
    });
    expectRefused(
      world,
      res,
      { kind: "delegated-capability-requires-user", nodeId: makeNodeId("read"), capability: CALENDAR_READ },
      "delegated",
    );
    expectNoJwksRequest(world);
  });

  test("FR-006: an agent-origin HITL run requiring a delegated capability is refused before the HITL fork", async () => {
    const world = await buildWorld();
    const res = await world.submit({ dag: "hitlDelegated", authorization: bearer(ADMIN_TOKEN) });
    expectRefused(
      world,
      res,
      { kind: "delegated-capability-requires-user", nodeId: makeNodeId("read"), capability: CALENDAR_READ },
      "hitlDelegated",
    );
  });

  test("FR-036: an Entra token sent to a run needing no delegation is refused delegated-token-unexpected with zero JWKS requests", async () => {
    const world = await buildWorld();
    const res = await world.submit({
      dag: "app",
      authorization: bearer(await world.realmUserToken()),
      delegated: bearer(await world.entraUserToken()),
    });
    expectRefused(world, res, { kind: "delegated-token-unexpected" }, "app");
    expectNoJwksRequest(world);
  });

  test("FR-008: with only DELEGATED_CLIENT_APPS unset, a delegated run is refused delegation-unconfigured naming that key", async () => {
    const world = await buildWorld({ delegation: { clients: undefined } });
    const res = await world.submit({
      dag: "delegated",
      authorization: bearer(await world.realmUserToken()),
      delegated: bearer(await world.entraUserToken()),
    });
    expectRefused(world, res, { kind: "delegation-unconfigured", missing: ["DELEGATED_CLIENT_APPS"] }, "delegated");
    expectNoJwksRequest(world);
  });

  test("FR-008: with only DELEGATED_SCOPE unset, a delegated run is refused delegation-unconfigured naming that key", async () => {
    const world = await buildWorld({ delegation: { scope: undefined } });
    const res = await world.submit({
      dag: "delegated",
      authorization: bearer(await world.realmUserToken()),
      delegated: bearer(await world.entraUserToken()),
    });
    expectRefused(world, res, { kind: "delegation-unconfigured", missing: ["DELEGATED_SCOPE"] }, "delegated");
    expectNoJwksRequest(world);
  });

  test("AS-022: a user run requiring delegation with no Entra token is refused 401 naming the header and the required audience", async () => {
    const world = await buildWorld();
    const res = await world.submit({ dag: "delegated", authorization: bearer(await world.realmUserToken()) });
    expectRefused(
      world,
      res,
      {
        kind: "delegated-token-required",
        requirements: [{ nodeId: makeNodeId("read"), capability: CALENDAR_READ }],
        audience: BLUEPRINT_CLIENT_ID,
      },
      "delegated",
    );
    expect(res.json.message).toEqual(expect.stringContaining(DELEGATED_HEADER));
    expect(res.json.message).toEqual(expect.stringContaining(BLUEPRINT));
  });

  test("FR-036: a malformed delegated header is refused delegated-token-invalid{malformed} with zero JWKS requests", async () => {
    for (const malformed of ["Basic abc", "Bearer ", "Bearer not-a-jwt", "Bearer a.b"]) {
      const world = await buildWorld();
      const res = await world.submit({
        dag: "delegated",
        authorization: bearer(await world.realmUserToken()),
        delegated: malformed,
      });
      expectRefused(world, res, { kind: "delegated-token-invalid", reason: "malformed" }, "delegated");
      expectNoJwksRequest(world);
    }
  });

  // The run-start verifier's claim checks (support/acceptance-world.ts), shared with re-authorization:
  // every DelegatedTokenInvalidReason but the header's own `malformed` (above).
  for (const row of Object.values(INVALID_ENTRA_TOKEN_CASES)) {
    const withheld = row.withheld === undefined ? "" : ", naming the check and never the claim value";
    test(`${row.requirement}: an Entra token failing the ${row.reason} check is refused delegated-token-invalid{${row.reason}} with no on-behalf-of exchange${withheld}`, async () => {
      const world = await buildWorld();
      const token = await world.entraUserToken(row.claims(), signers[row.signer]);
      const res = await world.submit({
        dag: "delegated",
        authorization: bearer(await world.realmUserToken()),
        delegated: bearer(token),
      });
      expectRefused(world, res, { kind: "delegated-token-invalid", reason: row.reason }, "delegated");
      if (row.withheld !== undefined) {
        expect(res.text).not.toContain(row.withheld);
        expect(JSON.stringify(world.workerLogger.lines)).not.toContain(row.withheld);
      }
    });
  }

  test("AS-021: an Entra token of another oid is refused identity-binding-mismatch{oid} before any node, with no token in the audit", async () => {
    const world = await buildWorld();
    const res = await world.submit({
      dag: "delegated",
      authorization: bearer(await world.realmUserToken()),
      delegated: bearer(await world.entraUserToken({ oid: OTHER_OID })),
    });
    expectRefused(world, res, { kind: "identity-binding-mismatch", field: "oid" }, "delegated");
    assertNoCredentialMaterial(capturedSurfaces({ audit: world.auditRecords }), world.ledger.needles());
  });

  test("FR-009: a realm principal of another tenant is refused identity-binding-mismatch{tid}", async () => {
    const world = await buildWorld();
    const res = await world.submit({
      dag: "delegated",
      authorization: bearer(await world.realmUserToken({ entra_tid: FOREIGN_TENANT })),
      delegated: bearer(await world.entraUserToken()),
    });
    expectRefused(world, res, { kind: "identity-binding-mismatch", field: "tid" }, "delegated");
  });
});

// ── Laws ─────────────────────────────────────────────────────────────────────

describe("CT-1 laws", () => {
  test("FR-006: refusal precedence — capability-unknown outranks requires-user, token checks and binding", async () => {
    const world = await buildWorld();
    const admin = await world.submit({ dag: "unknown", authorization: bearer(ADMIN_TOKEN), delegated: "Bearer not-a-jwt" });
    expect(refusalOf(admin).kind).toBe("capability-unknown");
    const user = await world.submit({
      dag: "unknown",
      authorization: bearer(await world.realmUserToken({ entra_oid: OTHER_OID })),
      delegated: bearer(await world.entraUserToken({ aud: AGENT_ENTRA_ID })),
    });
    expect(refusalOf(user).kind).toBe("capability-unknown");
    expectNothingPastAdmission(world);
    expectNoJwksRequest(world);
  });

  test("FR-006: refusal precedence — agent-client-unmapped outranks delegated-capability-requires-user", async () => {
    const world = await buildWorld();
    const res = await world.submit({ dag: "unmappedDelegated", authorization: bearer(ADMIN_TOKEN) });
    expectRefused(world, res, { kind: "agent-client-unmapped", dagId: DAGS.unmappedDelegated.id }, "unmappedDelegated");
  });

  test("FR-008: refusal precedence — a dark delegation leg outranks token-required and every token check, with zero JWKS requests", async () => {
    const world = await buildWorld({ delegation: { clients: undefined, scope: undefined } });
    const noToken = await world.submit({ dag: "delegated", authorization: bearer(await world.realmUserToken()) });
    expect(refusalOf(noToken)).toEqual({
      kind: "delegation-unconfigured",
      missing: ["DELEGATED_CLIENT_APPS", "DELEGATED_SCOPE"],
    });
    const badToken = await world.submit({
      dag: "delegated",
      authorization: bearer(await world.realmUserToken()),
      delegated: bearer(await world.entraUserToken({}, signers.rogue)),
    });
    expect(refusalOf(badToken).kind).toBe("delegation-unconfigured");
    expectNothingPastAdmission(world);
    expectNoJwksRequest(world);
  });

  test("AS-023: claim checks refuse in AD-7's order — signature before every claim, audience before expiry, a token check before binding", async () => {
    const world = await buildWorld();
    const realm = bearer(await world.realmUserToken());
    const cases: readonly { readonly token: string; readonly reason: string }[] = [
      { token: await world.entraUserToken({ aud: AGENT_ENTRA_ID, exp: nowSec() - 3600 }, signers.rogue), reason: "signature" },
      { token: await world.entraUserToken({ ver: "1.0", iss: "https://sts.windows.net/x/" }), reason: "version" },
      { token: await world.entraUserToken({ aud: AGENT_ENTRA_ID, exp: nowSec() - 3600, nbf: nowSec() - 7200 }), reason: "audience" },
      { token: await world.entraUserToken({ azp: UNLISTED_CLIENT, scp: "User.Read" }), reason: "client" },
      { token: await world.entraUserToken({ oid: OTHER_OID, exp: nowSec() - 3600, nbf: nowSec() - 7200 }), reason: "expired" },
    ];
    for (const c of cases) {
      const res = await world.submit({ dag: "delegated", authorization: realm, delegated: bearer(c.token) });
      expect(refusalOf(res)).toEqual({ kind: "delegated-token-invalid", reason: c.reason });
    }
    expectNothingPastAdmission(world);
  });

  test("AS-023: every refusal status is the one the refusal table gives, served through errorResponse", async () => {
    const world = await buildWorld();
    const realm = bearer(await world.realmUserToken());
    const submissions: readonly Submission[] = [
      { dag: "unknown", authorization: bearer(ADMIN_TOKEN) },
      { dag: "unmapped", authorization: bearer(ADMIN_TOKEN) },
      { dag: "delegated", authorization: bearer(ADMIN_TOKEN) },
      { dag: "app", authorization: realm, delegated: bearer(await world.entraUserToken()) },
      { dag: "delegated", authorization: realm },
      { dag: "delegated", authorization: realm, delegated: bearer(await world.entraUserToken({ ver: "1.0" })) },
      { dag: "delegated", authorization: realm, delegated: bearer(await world.entraUserToken({ oid: OTHER_OID })) },
    ];
    for (const s of submissions) {
      const res = await world.submit(s);
      const refusal = refusalOf(res);
      expect(res.status).toBe(refusalStatusOf(refusal));
      expect(res.json.error).toBe("run-authority-refused");
    }
    expectNothingPastAdmission(world);
  });
});

// ── Admin and team paths, unchanged (FR-018) ─────────────────────────────────

describe("CT-1 admin and team paths", () => {
  test("FR-018: a submission with no Authorization header is 401 before admission", async () => {
    const world = await buildWorld();
    const res = await world.submit({ dag: "app" });
    expect(res.status).toBe(401);
    expect(res.json.error).toBe("unauthorized");
    expect(res.response.headers.get("WWW-Authenticate")).toBe("Bearer");
    expectNothingPastAdmission(world);
  });

  test("FR-018: an unknown team token is 401 invalid bearer token before admission", async () => {
    const world = await buildWorld();
    const res = await world.submit({ dag: "app", authorization: bearer(formatToken(new Uint8Array(32).fill(7))) });
    expect(res.status).toBe(401);
    expect(res.json.error).toBe("unauthorized");
    expectNothingPastAdmission(world);
  });

  test("FR-018: a team token on another team's DAG is 403 forbidden before admission", async () => {
    const world = await buildWorld();
    const res = await world.submit({ dag: "teamB", authorization: bearer(world.teamTokens.teamA) });
    expect(res.status).toBe(403);
    expect(res.json.error).toBe("forbidden");
    expectNothingPastAdmission(world);
  });

  test("FR-018: on an unbrokered host an admin run is admitted unbrokered, its requirements passed through", async () => {
    const world = await buildWorld({ brokered: false });
    const res = await world.submit({ dag: "app", authorization: bearer(ADMIN_TOKEN) });
    expect(res.status).toBe(200);
    const authority = variantOf(onlyExecutedAuthority(world), "unbrokered");
    expect(authority.principal).toEqual({ kind: "agent" });
    expect([...authority.access.passThrough]).toEqual([MAIL_SEND]);
    expect(world.fakes.tokenEgress()).toBe(0);
  });

  test("FR-018: on an unbrokered host a team-token run is admitted unbrokered and another team's DAG stays 403", async () => {
    const world = await buildWorld({ brokered: false });
    const own = await world.submit({ dag: "plain", authorization: bearer(world.teamTokens.teamA) });
    expect(own.status).toBe(200);
    expect(onlyExecutedAuthority(world)).toMatchObject({ kind: "unbrokered", principal: { kind: "agent" } });
    const other = await world.submit({ dag: "teamB", authorization: bearer(world.teamTokens.teamA) });
    expect(other.status).toBe(403);
    expect(other.json.error).toBe("forbidden");
  });
});

// ── Through the supervisor proxy (FR-036) ────────────────────────────────────

describe("CT-1 through proxyToWorker", () => {
  test("FR-036: a forged X-Fugue-Tenant never reaches the worker; only the supervisor's signed value does", async () => {
    const world = await buildWorld();
    const res = await world.submit({
      dag: "hitlDelegated",
      authorization: bearer(await world.realmUserToken()),
      delegated: bearer(await world.entraUserToken()),
      forgedTenant: "acme.0000000000000000000000000000000000000000000000000000000000000000",
    });
    expect(res.status).toBe(202);
    expect(world.uds.exchanges[0]?.headers[TENANT_HEADER_NAME.toLowerCase()]).toBe(
      signTenantHeader(SUPERVISOR_HMAC_KEY, TENANT_ID),
    );
  });

  test("FR-036: a refusal keeps the worker's status and body across the proxy", async () => {
    const world = await buildWorld();
    const res = await world.submit({ dag: "delegated", authorization: bearer(await world.realmUserToken()) });
    expect(res.status).toBe(401);
    const exchange = world.uds.exchanges[0];
    expect(exchange?.status).toBe(res.status);
    expect(exchange?.body).toBe(res.text);
    expect(refusalOf(res).kind).toBe("delegated-token-required");
  });

  test("FR-036: no proxy log line carries the delegated token, also when the worker is unreachable", async () => {
    const world = await buildWorld();
    const realm = bearer(await world.realmUserToken());
    const presented = bearer(await world.entraUserToken());
    await world.submit({ dag: "hitlDelegated", authorization: realm, delegated: presented });
    world.uds.setReachable(false);
    await expect(world.submit({ dag: "hitlDelegated", authorization: realm, delegated: presented })).rejects.toThrow(
      "proxyToWorker failed",
    );
    expect(world.proxyLogger.lines.length).toBeGreaterThan(0);
    assertNoCredentialMaterial(capturedSurfaces({ logs: world.proxyLogger.lines, errors: world.errors }), world.ledger.needles());
  });
});

// ── No credential material at run start (AS-037) ─────────────────────────────

/**
 * What a battery submission must be answered with, so the scan never passes
 * over a body that did not take the path the row targets: admitted at its
 * status, refused through errorResponse with (at least) this refusal at the
 * table's status, or refused by authentication before admission.
 */
type BatteryOutcome =
  | { readonly kind: "admitted"; readonly status: 200 | 202 }
  | { readonly kind: "refused"; readonly refusal: { readonly kind: RunAuthorityRefusal["kind"] } & Readonly<Record<string, unknown>> }
  | { readonly kind: "unauthenticated" };

type BatteryRow = readonly [Submission, BatteryOutcome];

const expectBatteryOutcome = (res: Submitted, outcome: BatteryOutcome): void =>
  match(outcome)
    .with({ kind: "admitted" }, ({ status }) => {
      expect(res.status).toBe(status);
    })
    .with({ kind: "refused" }, ({ refusal }) => {
      const served = refusalOf(res);
      expect(served).toMatchObject(refusal);
      expect(res.status).toBe(refusalStatusOf(served));
    })
    .with({ kind: "unauthenticated" }, () => {
      expect(res.status).toBe(401);
      expect(res.json.error).toBe("unauthorized");
    })
    .exhaustive();

describe("CT-1 credential material", () => {
  test("AS-037: no sentinel realm or Entra user token, nor any encoding or segment of one, appears on any run-start surface", async () => {
    const world = await buildWorld();
    const realm = bearer(await world.realmUserToken());
    const invalid = (reason: string): BatteryOutcome => ({ kind: "refused", refusal: { kind: "delegated-token-invalid", reason } });
    const battery: readonly BatteryRow[] = [
      [{ dag: "app", authorization: realm }, { kind: "admitted", status: 200 }],
      [{ dag: "hitlApp", authorization: realm }, { kind: "admitted", status: 202 }],
      [{ dag: "hitlDelegated", authorization: realm, delegated: bearer(await world.entraUserToken()) }, { kind: "admitted", status: 202 }],
      [{ dag: "delegated", authorization: realm, delegated: bearer(await world.entraUserToken()) }, { kind: "admitted", status: 200 }],
      [
        { dag: "unknown", authorization: realm, delegated: bearer(await world.entraUserToken()) },
        { kind: "refused", refusal: { kind: "capability-unknown" } },
      ],
      [{ dag: "unmapped", authorization: realm }, { kind: "refused", refusal: { kind: "agent-client-unmapped" } }],
      [
        { dag: "delegated", authorization: bearer(ADMIN_TOKEN), delegated: bearer(await world.entraUserToken()) },
        { kind: "refused", refusal: { kind: "delegated-capability-requires-user" } },
      ],
      [
        { dag: "app", authorization: realm, delegated: bearer(await world.entraUserToken()) },
        { kind: "refused", refusal: { kind: "delegated-token-unexpected" } },
      ],
      [{ dag: "delegated", authorization: realm }, { kind: "refused", refusal: { kind: "delegated-token-required" } }],
      [{ dag: "delegated", authorization: realm, delegated: "Bearer not-a-jwt" }, invalid("malformed")],
      [{ dag: "delegated", authorization: realm, delegated: bearer(await world.entraUserToken({}, signers.rogue)) }, invalid("signature")],
      [
        { dag: "delegated", authorization: realm, delegated: bearer(await world.entraUserToken({ iss: "https://evil.example/v2.0" })) },
        invalid("issuer"),
      ],
      [{ dag: "delegated", authorization: realm, delegated: bearer(await world.entraUserToken({ tid: FOREIGN_TENANT })) }, invalid("tenant")],
      [{ dag: "delegated", authorization: realm, delegated: bearer(await world.entraUserToken({ aud: AGENT_ENTRA_ID })) }, invalid("audience")],
      [{ dag: "delegated", authorization: realm, delegated: bearer(await world.entraUserToken({ azp: UNLISTED_CLIENT })) }, invalid("client")],
      [
        { dag: "delegated", authorization: realm, delegated: bearer(await world.entraUserToken({ exp: nowSec() - 3600, nbf: nowSec() - 7200 })) },
        invalid("expired"),
      ],
      [
        { dag: "delegated", authorization: realm, delegated: bearer(await world.entraUserToken({ nbf: nowSec() + 3600 })) },
        invalid("not-yet-valid"),
      ],
      [{ dag: "delegated", authorization: realm, delegated: bearer(await world.entraUserToken({ scp: undefined })) }, invalid("not-delegated")],
      [{ dag: "delegated", authorization: realm, delegated: bearer(await world.entraUserToken({ scp: "User.Read" })) }, invalid("scope")],
      [{ dag: "delegated", authorization: realm, delegated: bearer(await world.entraUserToken({ ver: "1.0" })) }, invalid("version")],
      [
        { dag: "delegated", authorization: realm, delegated: bearer(await world.entraUserToken({ oid: OTHER_OID })) },
        { kind: "refused", refusal: { kind: "identity-binding-mismatch", field: "oid" } },
      ],
      [{ dag: "delegated", authorization: bearer(await world.realmUserToken({ exp: nowSec() - 3600 })) }, { kind: "unauthenticated" }],
    ];
    // Each submission exercised the path it was written for: admitted, or refused for its own reason.
    for (const [submission, outcome] of battery) expectBatteryOutcome(await world.submit(submission), outcome);

    // The admitted ones were admitted; every response is captured.
    expect(world.observed.hitlStarts.length).toBe(2);
    expect(world.responses).toHaveLength(battery.length);

    assertNoCredentialMaterial(
      capturedSurfaces({
        httpResponses: world.responses.map((r) => ({
          status: r.status,
          headers: Object.fromEntries(r.response.headers),
          body: r.text,
        })),
        logs: [...world.workerLogger.lines, ...world.proxyLogger.lines],
        audit: world.auditRecords,
        spans: world.spans,
        errors: world.errors,
        origins: [...world.observed.executions, ...world.observed.hitlStarts],
      }),
      world.ledger.needles(),
    );
  });
});
