/**
 * Run-start admission, composed (adapters/run-authority-admission.ts): pass 1,
 * the Entra user-token verifier only on a verify-delegated step, then pass 2;
 * and the re-authorization verifier composed over the same legs and keys.
 *
 * Nothing on the admission path is stubbed: the deployment (BARE_HOST_ENV
 * plus its realm, Entra and delegation keys) is parsed by the production
 * config parser and planned by planAuthorityLegs, the catalog is the kit's
 * (the production catalog parser's), and every user token is checked by the
 * real verifier through createEntraJwks over a recording JWKS transport,
 * signed by an in-process RS256 key, against the composition's own clock. The
 * only fakes are that transport and the key.
 */

import { beforeAll, describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import { SignJWT, errors, exportJWK, generateKeyPair, type CryptoKey, type JWK } from "jose";
import { dagId as makeDagId, nodeId as makeNodeId, runId as makeRunId } from "@fuguejs/framework";
import type { Result, RunId } from "@fuguejs/framework";
import { canonicalTeam, type AgentClientId } from "../../domain/auth.js";
import { brokeringOf, planAuthorityLegs } from "../../domain/authority-legs.js";
import { parseHostConfig } from "../../domain/config.js";
import { openDelegationWindow } from "../../domain/delegated-custody.js";
import type { VerifyReauthorizationFn } from "../../domain/delegated-custody-contract.js";
import { durationOfSeconds, epochMsOf } from "../../domain/duration.js";
import { jwksUriFor } from "../../domain/entra-user-token.js";
import { redactSecret } from "../../domain/redacted-secret.js";
import type { RegisteredDag } from "../../domain/registry.js";
import { boundAuthorityOf } from "../../domain/bound-authority.js";
import { planRunAuthority, requirementsOf } from "../../domain/run-authority.js";
import type {
  AdmissionRefusal,
  AdmissionStep,
  AdmitRunAuthorityFn,
  AuthorityLegs,
  BoundAuthority,
  DelegatedHeader,
  EntraClientId,
  EntraObjectId,
  JwksTransport,
  PlanRefusal,
  RealmSubject,
  RunAuthorityIdentity,
  UserDelegatedAuthority,
} from "../../domain/run-authority-contract.js";
import { createEntraJwks } from "../entra-user-token-verifier.js";
import { createReauthorizationVerifier, createRunAuthorityAdmission } from "../run-authority-admission.js";
import { CATALOG, MAIL_SEND, SITES_READ, TENANT, unwrap } from "./fixtures/capability-authority-kit.js";
import { BARE_HOST_ENV } from "./fixtures/delegation-deployment.js";

// ── The deployment under test ────────────────────────────────────────────────

const ISSUER = "https://realm.unit.test/realms/fugue";
const BLUEPRINT = "b1e2c3d4-5f60-4718-a9b0-c1d2e3f4a5b6";
const AGENT = "fugue-agent-mail";
const AGENT_APP = "a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d";
const CLIENT_APP = "c0ffee00-1234-4abc-8def-0123456789ab";
const SCOPE = "access_agent";
const USER_SUB = "realm-user-7f3a";
const USER_OID = "0a1b2c3d-4e5f-4a6b-9c7d-8e9f0a1b2c3d";
const OTHER_OID = "1b2c3d4e-5f6a-4b7c-8d9e-0f1a2b3c4d5e";
const TEAM_A = canonicalTeam("team-a");
const KID = "entra-key-1";

// The tenant, the capabilities (MAIL_SEND app, SITES_READ delegated) and their CATALOG are the kit's.
/** In a brokered namespace and absent from the kit's catalog: capability-unknown. */
const FILES_READ = "msgraph:files.read";
const NOT_BROKERED = "documents:read";

/** A registered DAG of fetch nodes, each requiring its capabilities: only `id`, `team` and the nodes are read by admission. */
const dagOf = (id: string, nodes: readonly { readonly id: string; readonly requires: readonly string[] }[]): RegisteredDag =>
  ({
    id: makeDagId(id),
    team: TEAM_A,
    dag: { id: makeDagId(id), nodes: nodes.map((n) => ({ id: n.id, kind: "fetch", requires: n.requires })), edges: [] },
  }) as unknown as RegisteredDag;

const DAGS = {
  app: dagOf("adm-app-dag", [{ id: "send", requires: [MAIL_SEND, NOT_BROKERED] }]),
  delegated: dagOf("adm-delegated-dag", [
    { id: "send", requires: [MAIL_SEND] },
    { id: "read", requires: [SITES_READ] },
  ]),
  unknown: dagOf("adm-unknown-dag", [
    { id: "read", requires: [SITES_READ] },
    { id: "files", requires: [FILES_READ] },
  ]),
  unmapped: dagOf("adm-unmapped-dag", [{ id: "read", requires: [SITES_READ] }]),
} as const;
type DagKey = keyof typeof DAGS;
const MAPPED: readonly DagKey[] = ["app", "delegated", "unknown"];

const TEAM: RunAuthorityIdentity = { kind: "team", team: TEAM_A, label: "team-a-ci" };
const ADMIN: RunAuthorityIdentity = { kind: "admin" };
const userOf = (oid: string): RunAuthorityIdentity => ({
  kind: "user",
  sub: USER_SUB as RealmSubject,
  azp: "leaddesk-frontend",
  entra: { oid: oid as EntraObjectId, tid: TENANT },
});
const USER = userOf(USER_OID);

type Delegation = { readonly [K in "DELEGATED_CLIENT_APPS" | "DELEGATED_SCOPE"]?: string };
type Deployment = { readonly brokered: boolean; readonly delegation?: Delegation };

const CUSTODY_KEYS = JSON.stringify({ active: "k1", keys: { k1: Buffer.from(new Uint8Array(32).fill(7)).toString("base64") } });

/** The host env of a brokered agent-id deployment whose delegation leg carries `delegation` (all three keys by default). */
const envOf = ({ brokered, delegation = { DELEGATED_CLIENT_APPS: CLIENT_APP, DELEGATED_SCOPE: SCOPE } }: Deployment) => ({
  ...BARE_HOST_ENV,
  ...(brokered
    ? {
        REALM_JWT_ISSUER: ISSUER,
        KEYCLOAK_AGENT_CLIENT_CREDENTIALS: JSON.stringify({ [AGENT]: { clientId: AGENT, clientSecret: "agent-secret" } }),
        AGENT_CLIENT_MAP: JSON.stringify(Object.fromEntries(MAPPED.map((k) => [DAGS[k].id, AGENT]))),
        ENTRA_TENANT_ID: TENANT,
        ENTRA_IDENTITY_MODEL: "agent-id",
        ENTRA_AGENT_BLUEPRINTS: JSON.stringify({ [AGENT]: BLUEPRINT }),
        ENTRA_AGENT_IDENTITIES: JSON.stringify({ [AGENT]: AGENT_APP }),
        DELEGATED_CUSTODY_KEYS: CUSTODY_KEYS,
        ...delegation,
      }
    : {}),
});

// ── The signing keys: Entra's, and a rogue key under Entra's kid ─────────────

type Signer = { readonly jwk: JWK; readonly key: CryptoKey };
const signerOf = async (): Promise<Signer> => {
  const { publicKey, privateKey } = await generateKeyPair("RS256", { extractable: true });
  return { jwk: { ...(await exportJWK(publicKey)), kid: KID, alg: "RS256", use: "sig" }, key: privateKey };
};

let entra: Signer;
let rogue: Signer;
beforeAll(async () => {
  entra = await signerOf();
  rogue = await signerOf();
});

const nowSec = (): number => Math.floor(Date.now() / 1000);

/** A user token Entra would issue for the agent-id deployment: every claim admission checks, then the overrides. */
const userToken = (claims: Readonly<Record<string, unknown>> = {}, signer: Signer = entra): Promise<string> =>
  new SignJWT({
    iss: `https://login.microsoftonline.com/${TENANT}/v2.0`,
    tid: TENANT,
    aud: BLUEPRINT,
    azp: CLIENT_APP,
    oid: USER_OID,
    scp: `User.Read ${SCOPE}`,
    ver: "2.0",
    nbf: nowSec() - 30,
    exp: nowSec() + 3600,
    ...claims,
  })
    .setProtectedHeader({ alg: "RS256", typ: "JWT", kid: KID })
    .sign(signer.key);

const present = (token: string): DelegatedHeader => ({ kind: "present", token: redactSecret(token) });

/** Time claims an hour past or an hour ahead of the wall clock, far outside the validator's clock skew: only an admission clock reading now refuses both. */
const expired = () => ({ nbf: nowSec() - 7200, exp: nowSec() - 3600 });
const notYetValid = () => ({ nbf: nowSec() + 3600, exp: nowSec() + 7200 });

// ── One admission per deployment ─────────────────────────────────────────────

type Admission = {
  readonly admit: AdmitRunAuthorityFn;
  readonly verifyReauthorization: VerifyReauthorizationFn;
  readonly legs: AuthorityLegs;
  /** Every JWKS URL fetched. */
  readonly jwksRequests: readonly string[];
  /** Pass 1 over exactly the input admission builds: the oracle of every statically decided submission. */
  readonly plan: (dag: DagKey, identity: RunAuthorityIdentity, header: DelegatedHeader) => Result<AdmissionStep, PlanRefusal>;
};

/** One deployment: env through parseHostConfig, legs through planAuthorityLegs, keys through a recording JWKS transport. */
const admissionFor = (deployment: Deployment, keysPublished = true): Admission => {
  const config = unwrap(parseHostConfig(envOf(deployment)), "host config");
  const legs = unwrap(planAuthorityLegs(config, config.REALM_JWT_ISSUER), "legs");
  const brokering = brokeringOf(config.REALM_JWT_ISSUER, legs, CATALOG);
  const jwksRequests: string[] = [];
  const transport: JwksTransport = async (url) => {
    jwksRequests.push(url);
    return keysPublished && url === jwksUriFor(TENANT)
      ? { status: 200, json: { keys: [entra.jwk] } }
      : { status: 404, json: {} };
  };
  const jwks = createEntraJwks(transport);
  const now = () => epochMsOf(Date.now());
  const agentClientMap = config.AGENT_CLIENT_MAP;
  return {
    admit: createRunAuthorityAdmission({ brokering, agentClientMap, jwks, now }),
    verifyReauthorization: createReauthorizationVerifier({ legs, jwks, now }),
    legs,
    jwksRequests,
    plan: (dag, identity, header) => {
      const id = DAGS[dag].id;
      return planRunAuthority({
        dagId: id,
        identity,
        agent: Object.hasOwn(agentClientMap, id) ? { kind: "mapped", agentClientId: AGENT as AgentClientId } : { kind: "unmapped" },
        requirements: requirementsOf(DAGS[dag].dag),
        brokering,
        header,
      });
    },
  };
};

let runs = 0;
const nextRunId = (): RunId => makeRunId(`adm-run-${++runs}`);

const refusalOf = async (a: Admission, dag: DagKey, identity: RunAuthorityIdentity, header: DelegatedHeader): Promise<AdmissionRefusal> => {
  const admitted = await a.admit(identity, DAGS[dag], header, nextRunId());
  if (admitted.ok) throw new Error(`expected a refusal, got ${admitted.value.plan.kind}`);
  return admitted.error;
};

const DELEGATING: Deployment = { brokered: true };

// ── Precedence through the composition ───────────────────────────────────────

describe("admitRunAuthority: refusal precedence through the composition", () => {
  test("FR-006: capability-unknown outranks every other refusal, naming every unknown requirement, with zero JWKS requests", async () => {
    const a = admissionFor({ brokered: true, delegation: {} });
    const token = present(await userToken());
    for (const identity of [TEAM, ADMIN, USER]) {
      for (const header of [{ kind: "absent" }, { kind: "malformed" }, token] as const) {
        expect(await refusalOf(a, "unknown", identity, header)).toEqual({
          kind: "capability-unknown",
          capabilities: [{ nodeId: makeNodeId("files"), capability: FILES_READ }],
        });
      }
    }
    expect(a.jwksRequests).toHaveLength(0);
  });

  test("FR-006, FR-036: each later static refusal in the total order, each with zero JWKS requests", async () => {
    const wired = admissionFor(DELEGATING);
    const dark = admissionFor({ brokered: true, delegation: {} });
    const token = present(await userToken());
    expect(await refusalOf(wired, "unmapped", USER, token)).toEqual({ kind: "agent-client-unmapped", dagId: DAGS.unmapped.id });
    expect(await refusalOf(wired, "delegated", TEAM, token)).toEqual({
      kind: "delegated-capability-requires-user",
      nodeId: makeNodeId("read"),
      capability: SITES_READ,
    });
    expect(await refusalOf(wired, "app", USER, token)).toEqual({ kind: "delegated-token-unexpected" });
    expect(await refusalOf(dark, "delegated", USER, token)).toEqual({
      kind: "delegation-unconfigured",
      missing: ["DELEGATED_CLIENT_APPS", "DELEGATED_SCOPE"],
    });
    expect(await refusalOf(wired, "delegated", USER, { kind: "absent" })).toEqual({
      kind: "delegated-token-required",
      requirements: [{ nodeId: makeNodeId("read"), capability: SITES_READ }],
      audience: BLUEPRINT as EntraClientId,
    });
    expect(await refusalOf(wired, "delegated", USER, { kind: "malformed" })).toEqual({
      kind: "delegated-token-invalid",
      reason: "malformed",
    });
    expect(wired.jwksRequests).toHaveLength(0);
    expect(dark.jwksRequests).toHaveLength(0);
  });

  test("FR-007, FR-008: only a verify-delegated step reaches the tenant's signing keys: the signature, then the claims, then the binding", async () => {
    const a = admissionFor(DELEGATING);
    expect(await refusalOf(a, "delegated", USER, present(await userToken({}, rogue)))).toEqual({
      kind: "delegated-token-invalid",
      reason: "signature",
    });
    expect(await refusalOf(a, "delegated", USER, present("not.a.jws"))).toEqual({ kind: "delegated-token-invalid", reason: "malformed" });
    expect(await refusalOf(a, "delegated", USER, present(await userToken({ aud: AGENT_APP })))).toEqual({
      kind: "delegated-token-invalid",
      reason: "audience",
    });
    expect(await refusalOf(a, "delegated", userOf(OTHER_OID), present(await userToken()))).toEqual({
      kind: "identity-binding-mismatch",
      field: "oid",
    });
    expect(a.jwksRequests.length).toBeGreaterThan(0);
    expect(new Set(a.jwksRequests)).toEqual(new Set([jwksUriFor(TENANT)]));
  });

  test("FR-008: the admission's clock judges the token's time claims: an expired token and a not-yet-valid one are delegated-token-invalid", async () => {
    const a = admissionFor(DELEGATING);
    expect(await refusalOf(a, "delegated", USER, present(await userToken(expired())))).toEqual({
      kind: "delegated-token-invalid",
      reason: "expired",
    });
    expect(await refusalOf(a, "delegated", USER, present(await userToken(notYetValid())))).toEqual({
      kind: "delegated-token-invalid",
      reason: "not-yet-valid",
    });
  });

  test("FR-007: a verified, bound token is admitted user-delegated-pending carrying exactly the presented token, under the run id and DAG given", async () => {
    const a = admissionFor(DELEGATING);
    const token = await userToken();
    const runId = nextRunId();
    const admitted = unwrap(await a.admit(USER, DAGS.delegated, present(token), runId), "admission");
    expect({ runId: admitted.runId, dagId: admitted.dagId, ownerTeam: admitted.ownerTeam }).toEqual({
      runId,
      dagId: DAGS.delegated.id,
      ownerTeam: TEAM_A,
    });
    const { plan } = admitted;
    if (plan.kind !== "user-delegated-pending") throw new Error(`expected a pending plan, got ${plan.kind}`);
    expect(plan.agentClientId).toBe(AGENT as AgentClientId);
    expect(plan.initiator).toEqual({
      realmSub: USER_SUB as RealmSubject,
      entra: { oid: USER_OID as EntraObjectId, tid: TENANT },
    });
    expect(plan.grant.token).toEqual(redactSecret(token));
    expect([...plan.access.delegated.keys()]).toEqual([SITES_READ]);
    expect([...plan.access.app.keys()]).toEqual([MAIL_SEND]);
  });

  test("an Entra signing-key outage is not a verdict on the token: admission rejects, for the shell to answer as an outage", async () => {
    const a = admissionFor(DELEGATING, false);
    const outage = a.admit(USER, DAGS.delegated, present(await userToken()), nextRunId());
    // The key fetch's own fault, unwrapped: never a delegated-token-invalid refusal, never another error.
    await expect(outage).rejects.toBeInstanceOf(errors.JOSEError);
    await expect(outage).rejects.toMatchObject({ code: "ERR_JOSE_GENERIC", message: "Expected 200 OK from the JSON Web Key Set HTTP response" });
    expect(a.jwksRequests).toHaveLength(1);
  });
});

// ── The composition is pass 1 wherever pass 1 decides ────────────────────────

type HeaderChoice = "absent" | "malformed" | "token";
type DeploymentChoice = "delegating" | "delegation-dark" | "unbrokered";

describe("admitRunAuthority: statically decided submissions pass through unchanged, with zero JWKS requests", () => {
  test("FR-007, AS-023: for every submission pass 1 refuses or decides, admission answers exactly that and never fetches a key", async () => {
    const worlds: Readonly<Record<DeploymentChoice, Admission>> = {
      delegating: admissionFor(DELEGATING),
      "delegation-dark": admissionFor({ brokered: true, delegation: { DELEGATED_SCOPE: SCOPE } }),
      unbrokered: admissionFor({ brokered: false }),
    };
    const token = await userToken();
    const headerOf = (choice: HeaderChoice): DelegatedHeader =>
      choice === "absent" ? { kind: "absent" } : choice === "malformed" ? { kind: "malformed" } : present(token);
    const seen = { refused: 0, decided: 0 };
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom<DeploymentChoice>("delegating", "delegation-dark", "unbrokered"),
        fc.constantFrom<DagKey>("app", "delegated", "unknown", "unmapped"),
        fc.constantFrom<RunAuthorityIdentity>(TEAM, ADMIN, USER, userOf(OTHER_OID)),
        fc.constantFrom<HeaderChoice>("absent", "malformed", "token"),
        async (deployment, dag, identity, choice) => {
          const a = worlds[deployment];
          const header = headerOf(choice);
          const step = a.plan(dag, identity, header);
          const runId = nextRunId();
          if (!step.ok) {
            seen.refused += 1;
            expect(await a.admit(identity, DAGS[dag], header, runId)).toEqual(step);
          } else if (step.value.kind === "decided") {
            seen.decided += 1;
            const admitted = unwrap(await a.admit(identity, DAGS[dag], header, runId), "admission");
            expect(admitted.plan).toEqual(step.value.plan);
            expect({ runId: admitted.runId, dagId: admitted.dagId, ownerTeam: admitted.ownerTeam }).toEqual({
              runId,
              dagId: DAGS[dag].id,
              ownerTeam: TEAM_A,
            });
          }
          expect(worlds["delegation-dark"].jwksRequests).toHaveLength(0);
          expect(worlds.unbrokered.jwksRequests).toHaveLength(0);
          expect(worlds.delegating.jwksRequests).toHaveLength(0);
        },
      ),
      { numRuns: 300 },
    );
    expect(seen.refused).toBeGreaterThan(0);
    expect(seen.decided).toBeGreaterThan(0);
  });

  test("FR-018: an unbrokered host admits every DAG, its requirements passed through, under the submitter's principal", async () => {
    const a = admissionFor({ brokered: false });
    const admitted = unwrap(await a.admit(USER, DAGS.unknown, { kind: "absent" }, nextRunId()), "admission");
    if (admitted.plan.kind !== "unbrokered") throw new Error(`expected an unbrokered plan, got ${admitted.plan.kind}`);
    expect(admitted.plan.principal.kind).toBe("user");
    expect([...admitted.plan.access.passThrough].sort()).toEqual([FILES_READ, SITES_READ].sort());
  });
});

// ── The re-authorization verifier ────────────────────────────────────────────

describe("createReauthorizationVerifier: planReauthorization, then the run-start verifier and pass 2", () => {
  /** A parked user-delegated run of the delegated DAG, admitted through the composition, for the recorded initiator. */
  const parkedRun = async (a: Admission): Promise<BoundAuthority<UserDelegatedAuthority>> => {
    const admitted = unwrap(await a.admit(USER, DAGS.delegated, present(await userToken()), nextRunId()), "admission");
    const { plan } = admitted;
    const { entra: leg } = a.legs;
    if (plan.kind !== "user-delegated-pending") throw new Error(`expected a pending plan, got ${plan.kind}`);
    if (leg.kind !== "wired" || leg.delegation.kind !== "wired") throw new Error("expected a delegating leg");
    const delegation = openDelegationWindow(epochMsOf(Date.now()), durationOfSeconds(600), leg.delegation.maxSec);
    const { agentClientId, initiator, access } = plan;
    return boundAuthorityOf({ runId: admitted.runId, authority: { kind: "user-delegated", agentClientId, initiator, access, delegation } });
  };

  test("AD-13: a static refusal fetches no key: another principal, then a missing token naming the run's audience", async () => {
    const a = admissionFor(DELEGATING);
    const bound = await parkedRun(a);
    const before = a.jwksRequests.length;
    expect(await a.verifyReauthorization(bound, userOf(OTHER_OID), present(await userToken({ oid: OTHER_OID })))).toEqual({
      ok: false,
      error: { kind: "reauthorization-initiator-mismatch", field: "oid" },
    });
    expect(await a.verifyReauthorization(bound, TEAM, { kind: "absent" })).toEqual({
      ok: false,
      error: { kind: "reauthorization-initiator-mismatch", field: "identity" },
    });
    expect(await a.verifyReauthorization(bound, USER, { kind: "absent" })).toEqual({
      ok: false,
      error: { kind: "reauthorization-token-required", audience: BLUEPRINT as EntraClientId },
    });
    expect(await a.verifyReauthorization(bound, USER, { kind: "malformed" })).toEqual({
      ok: false,
      error: { kind: "delegated-token-invalid", reason: "malformed" },
    });
    expect(a.jwksRequests).toHaveLength(before);
  });

  test("AD-13: a fresh token from the recorded initiator is verified into a grant carrying exactly that token", async () => {
    const a = admissionFor(DELEGATING);
    const bound = await parkedRun(a);
    const again = await userToken({ jti: "re-authorization" });
    const grant = unwrap(await a.verifyReauthorization(bound, USER, present(again)), "re-authorization");
    expect(grant.token).toEqual(redactSecret(again));
    expect(grant.claims.principal).toEqual({ oid: USER_OID as EntraObjectId, tid: TENANT });
  });

  test("AD-13, INV-5: a re-authorization token is checked against exactly the run-start audience and signing keys", async () => {
    const a = admissionFor(DELEGATING);
    const bound = await parkedRun(a);
    expect(await a.verifyReauthorization(bound, USER, present(await userToken({ aud: AGENT_APP })))).toEqual({
      ok: false,
      error: { kind: "delegated-token-invalid", reason: "audience" },
    });
    expect(await a.verifyReauthorization(bound, USER, present(await userToken({}, rogue)))).toEqual({
      ok: false,
      error: { kind: "delegated-token-invalid", reason: "signature" },
    });
  });

  test("AD-13: the verifier's clock judges a re-authorization token's time claims: expired and not-yet-valid are refused", async () => {
    const a = admissionFor(DELEGATING);
    const bound = await parkedRun(a);
    expect(await a.verifyReauthorization(bound, USER, present(await userToken(expired())))).toEqual({
      ok: false,
      error: { kind: "delegated-token-invalid", reason: "expired" },
    });
    expect(await a.verifyReauthorization(bound, USER, present(await userToken(notYetValid())))).toEqual({
      ok: false,
      error: { kind: "delegated-token-invalid", reason: "not-yet-valid" },
    });
  });

  test("AD-13: a host whose delegation leg went dark refuses delegation-unconfigured naming its keys, before any key fetch", async () => {
    const bound = await parkedRun(admissionFor(DELEGATING));
    const dark = admissionFor({ brokered: true, delegation: { DELEGATED_CLIENT_APPS: CLIENT_APP } });
    expect(await dark.verifyReauthorization(bound, USER, present(await userToken()))).toEqual({
      ok: false,
      error: { kind: "delegation-unconfigured", missing: ["DELEGATED_SCOPE"] },
    });
    expect(dark.jwksRequests).toHaveLength(0);
  });
});
