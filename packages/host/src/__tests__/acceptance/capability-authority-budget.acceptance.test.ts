/**
 * CT-2 acceptance — the downstream credential acquisition budget (AS-035, the
 * automated-suite clause of NFR-001 and NFR-002).
 *
 * The measured path is the behaviour tests' path: a run admitted by the
 * wiring's admitRunAuthority, its handles minted inside a
 * withEstablishedAuthority bracket of composeRunAuthorityWiring's lifecycle,
 * each Invocation derived by invocationFor and minted by the bracket's broker.
 * Every transport answers without delay and the realm answers with an
 * assertion signed before measuring, so every measured millisecond is
 * host-added: the scope gate, the realm mint, the assertion inspection, the
 * Entra acquisition of the configured model, the custody read and open when
 * delegated, the handle build and the audit record.
 *
 * Cold: each sample runs on a fresh wiring, its run admitted and its bracket
 * open (delegation established) before the timed region; the bracket closes
 * after it. Hit: one bracket, one cold acquisition before measuring, then every
 * sample is served from the cache with zero transport calls.
 *
 * Audit stays on the measured path (SC-009): every cold sample emits exactly one
 * brokerAuditPayload record on the wiring's audit channel, a mint whose
 * acquisition is `minted`, and every cache-hit sample exactly one whose
 * acquisition is `cache-reuse`. A host that dropped the record to meet the
 * budget fails here.
 */

import { beforeAll, describe, expect, test } from "bun:test";
import { dagId as makeDagId, invocationFor, nodeId as makeNodeId, runId as makeRunId } from "@fuguejs/framework";
import type { Invocation, Result, RunId } from "@fuguejs/framework";
import type { brokerAuditPayload } from "../../adapters/broker-audit.js";
import { durationOfMs, epochMsOf } from "../../domain/duration.js";
import { parseHostConfig } from "../../domain/config.js";
import { redactSecret } from "../../domain/redacted-secret.js";
import type {
  AuthorizedRun,
  CapabilityCatalog,
  ComposeRunAuthorityWiringFn,
  DelegatedHeader,
  EntraObjectId,
  EntraTenantId,
  RealmSubject,
  RunAuthorityIdentity,
  RunMintingAuthority,
  RunStartWiring,
} from "../../domain/run-authority-contract.js";
import type { HostConfig } from "../../domain/config.js";
import {
  ENTRA_EXCHANGE_AUDIENCE,
  createCapturingAuditSink,
  createCapturingLogger,
  createCapturingTracer,
  createIdentityTransports,
  createInMemoryRedis,
  identityDeploymentEnv,
} from "./support/identity-fakes.js";
import type { CapturingAuditSink, IdentityDeployment, IdentityTransportFakes } from "./support/identity-fakes.js";
import { createCredentialLedger } from "./support/credential-sentinel.js";
import {
  AGENT_CLIENT,
  AGENT_ENTRA_ID,
  ALLOWED_CLIENT,
  BLUEPRINT,
  ENTRA_TENANT,
  TEAM_A,
  TENANT_ID,
  USER_OID,
  USER_SUB,
  acceptanceDag,
  createAcceptanceSigners,
  identityDeploymentOf,
  nowSec,
} from "./support/acceptance-world.js";
import type { AcceptanceSigners } from "./support/acceptance-world.js";
import { TIMED_SAMPLES, WARM_UP_ITERATIONS, measureLatency } from "./support/latency-budget.js";

const COLD_BUDGET_MS = 10;
const HIT_BUDGET_MS = 5;

type Model = "agent-id" | "app-registration";
type Mode = "app" | "delegated";
const MODELS: readonly Model[] = ["agent-id", "app-registration"];
const MODES: readonly Mode[] = ["app", "delegated"];

/** Entra token requests one cold acquisition makes: blueprint then agent identity, or the app alone. */
const ENTRA_STEPS: Readonly<Record<Model, number>> = { "agent-id": 2, "app-registration": 1 };

const MAIL_SEND = "msgraph:mail.send";
const SITES_READ = "msgraph:sites.read";
const CAPABILITY: Readonly<Record<Mode, typeof MAIL_SEND | typeof SITES_READ>> = { app: MAIL_SEND, delegated: SITES_READ };

const TEST_CATALOG = {
  [MAIL_SEND]: { authority: "app", resource: "graph" },
  [SITES_READ]: { authority: "delegated", resource: "graph" },
} as const;

const DAGS: Readonly<Record<Mode, ReturnType<typeof acceptanceDag>>> = {
  app: acceptanceDag("budget-app-dag", TEAM_A, [{ id: "send", requires: [MAIL_SEND] }]),
  delegated: acceptanceDag("budget-delegated-dag", TEAM_A, [{ id: "read", requires: [SITES_READ] }]),
};
const NODE: Readonly<Record<Mode, string>> = { app: "send", delegated: "read" };

const BASE_DEPLOYMENT = identityDeploymentOf({ mappedDags: [DAGS.app.id, DAGS.delegated.id] });
const REALM_ISSUER = BASE_DEPLOYMENT.realm?.issuer ?? "";
const DELEGATED_SCOPE = BASE_DEPLOYMENT.delegation?.scope ?? "access_agent";

const deploymentFor = (model: Model): IdentityDeployment => ({
  ...BASE_DEPLOYMENT,
  entra: {
    tenant: ENTRA_TENANT,
    model,
    ...(model === "agent-id" ? { blueprint: BLUEPRINT } : {}),
    agentIdentities: { [AGENT_CLIENT]: AGENT_ENTRA_ID },
  },
});

/** The realm identity admission receives; test constants stand in for verified realm claims (CT-1 decides that path). */
const USER_IDENTITY: RunAuthorityIdentity = {
  kind: "user",
  sub: USER_SUB as RealmSubject,
  azp: "leaddesk-frontend",
  entra: { oid: USER_OID as EntraObjectId, tid: ENTRA_TENANT as EntraTenantId },
};
const TEAM_IDENTITY: RunAuthorityIdentity = { kind: "team", team: TEAM_A, label: "team-a-ci" };

const unwrap = <T, E>(r: Result<T, E>, what: string): T => {
  if (!r.ok) throw new Error(`${what}: ${JSON.stringify(r.error)}`);
  return r.value;
};

const NO_LLM_METER = (): never => {
  throw new Error("no LLM capability is minted on the capability authority path");
};

// ── Boot inputs, prepared once per testcase ──────────────────────────────────

let signers: AcceptanceSigners;

beforeAll(async () => {
  signers = await createAcceptanceSigners();
});

/** Everything a fresh wiring is built from, signed and parsed before any sample. */
type BootInputs = {
  readonly model: Model;
  readonly compose: ComposeRunAuthorityWiringFn;
  readonly config: HostConfig;
  readonly catalog: CapabilityCatalog;
  /** The realm's answer per requested scope: an assertion signed ahead, so the realm transport costs nothing. */
  readonly assertions: ReadonlyMap<string, string>;
  readonly userToken: string;
};

/** Loads the wiring module lazily, first: a failure to load it fails this testcase alone, never collection. */
const bootInputsFor = async (model: Model): Promise<BootInputs> => {
  const { composeRunAuthorityWiring } = await import("../../adapters/run-authority-wiring.js");
  const { parseCapabilityCatalog } = await import("../../domain/capability-catalog.js");
  const config = unwrap(
    parseHostConfig({
      ...identityDeploymentEnv(deploymentFor(model)),
      AGENT_CLIENT_SCOPES: JSON.stringify({ [AGENT_CLIENT]: [MAIL_SEND, SITES_READ] }),
    }),
    "host config",
  );
  const catalog = unwrap(parseCapabilityCatalog(TEST_CATALOG), "test catalog");
  const assertions = new Map<string, string>();
  for (const capability of [MAIL_SEND, SITES_READ]) {
    const scope = `entra-exchange ${capability}`;
    assertions.set(
      scope,
      await signers.realm.sign({
        iss: REALM_ISSUER,
        aud: [ENTRA_EXCHANGE_AUDIENCE],
        azp: AGENT_CLIENT,
        sub: `service-account-${AGENT_CLIENT}`,
        scope,
        iat: nowSec(),
        exp: nowSec() + 3600,
      }),
    );
  }
  const userToken = await signers.entra.sign({
    iss: `https://login.microsoftonline.com/${ENTRA_TENANT}/v2.0`,
    tid: ENTRA_TENANT,
    aud: model === "agent-id" ? BLUEPRINT : AGENT_ENTRA_ID,
    azp: ALLOWED_CLIENT,
    oid: USER_OID,
    sub: "entra-pairwise-subject",
    scp: `User.Read ${DELEGATED_SCOPE}`,
    ver: "2.0",
    iat: nowSec(),
    nbf: nowSec() - 30,
    exp: nowSec() + 3600,
  });
  return { model, compose: composeRunAuthorityWiring, config, catalog, assertions, userToken };
};

type Booted = { readonly wiring: RunStartWiring; readonly fakes: IdentityTransportFakes; readonly audit: CapturingAuditSink };

/** One fresh wiring over zero-latency fakes: the realm answers each mint with its pre-signed assertion. */
const boot = (inputs: BootInputs): Booted => {
  const fakes = createIdentityTransports({
    ledger: createCredentialLedger(),
    realm: { issuer: REALM_ISSUER, signer: signers.realm },
    entra: { tenants: [ENTRA_TENANT], signer: signers.entra },
    script: {
      realmToken: (request) => {
        const assertion = inputs.assertions.get(request.form.scope ?? "");
        return assertion === undefined
          ? undefined
          : { status: 200, json: { access_token: assertion, token_type: "Bearer", expires_in: 3600, scope: request.form.scope } };
      },
    },
  });
  const audit = createCapturingAuditSink();
  const wiring = unwrap(
    inputs.compose({
      config: inputs.config,
      catalog: inputs.catalog,
      redis: createInMemoryRedis().redis,
      routedTenant: TENANT_ID,
      transports: fakes.transports,
      logger: createCapturingLogger(),
      tracer: createCapturingTracer(),
      audit: audit.sink,
      now: () => epochMsOf(Date.now()),
    }),
    "composeRunAuthorityWiring",
  );
  return { wiring, fakes, audit };
};

// ── An open bracket ──────────────────────────────────────────────────────────

/** A run's bracket held open across samples: the minting authority and the Invocation, built outside the timed region. */
type OpenBracket = {
  readonly runId: RunId;
  readonly fakes: IdentityTransportFakes;
  readonly audit: CapturingAuditSink;
  readonly minting: RunMintingAuthority;
  readonly invocation: Invocation;
  readonly close: () => Promise<void>;
};

const openBracket = async (inputs: BootInputs, mode: Mode, runNumber: number): Promise<OpenBracket> => {
  const { wiring, fakes, audit } = boot(inputs);
  const registered = DAGS[mode];
  const runId = makeRunId(`budget-run-${runNumber}`);
  const header: DelegatedHeader = mode === "delegated" ? { kind: "present", token: redactSecret(inputs.userToken) } : { kind: "absent" };
  const identity = mode === "delegated" ? USER_IDENTITY : TEAM_IDENTITY;
  const admitted = unwrap(await wiring.admitRunAuthority(identity, registered, header, runId), "admission");
  let release: () => void = () => undefined;
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  let opened: (run: AuthorizedRun) => void = () => undefined;
  const authorized = new Promise<AuthorizedRun>((resolve) => {
    opened = resolve;
  });
  const settled = wiring.lifecycle.withEstablishedAuthority(admitted, durationOfMs(60_000), async (run) => {
    opened(run);
    await released;
    return { ending: { outcome: "completed" }, value: undefined };
  });
  const first = await Promise.race([
    authorized.then((run) => ({ kind: "open" as const, run })),
    settled.then((result) => ({ kind: "settled" as const, result })),
  ]);
  if (first.kind === "settled") throw new Error(`the bracket did not open: ${JSON.stringify(first.result)}`);
  if (first.run.kind !== "brokered") throw new Error(`expected a brokered run, got ${first.run.kind}`);
  const minting = first.run.minting;
  const invocation = invocationFor(
    { ...minting, meterLlm: NO_LLM_METER },
    { runId, dagId: makeDagId(registered.id), nodeId: makeNodeId(NODE[mode]) },
  );
  return {
    runId,
    fakes,
    audit,
    minting,
    invocation,
    close: async () => {
      release();
      unwrap(await settled, "bracket");
    },
  };
};

const tokenEgress = (fakes: IdentityTransportFakes): { readonly realm: number; readonly entra: number } => ({
  realm: fakes.requests.realmToken.length,
  entra: fakes.requests.entraToken.length,
});

// ── Audit records ────────────────────────────────────────────────────────────

/** One mint, reuse or refusal record: brokerAuditPayload's fields, as one structured line on the wiring's audit channel. */
type BrokerAuditRecord = ReturnType<typeof brokerAuditPayload>;

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The broker audit records the bracket's run emitted between two positions of its audit channel. */
const brokerAuditBetween = (bracket: OpenBracket, from: number, to: number): readonly BrokerAuditRecord[] =>
  bracket.audit.records
    .slice(from, to)
    .flatMap((r) => r.args.filter(isRecord))
    .filter((payload) => payload.runId === bracket.runId && typeof payload.scope === "string" && typeof payload.nodeId === "string");

/** A record's outcome and subject, the fields this budget pins. */
const mintSummary = (record: BrokerAuditRecord) => ({
  result: record.result,
  acquisition: record.acquisition,
  scope: record.scope,
  nodeId: record.nodeId,
});

/** The budget's audit law: one sample's records summarise to exactly one mint for the node's capability, with this acquisition. */
const oneMintRecordPerSample = (samples: number, mode: Mode, acquisition: "minted" | "cache-reuse") =>
  Array.from({ length: samples }, () => [{ result: "mint", acquisition, scope: CAPABILITY[mode], nodeId: NODE[mode] }]);

// ── The budgets ──────────────────────────────────────────────────────────────

for (const model of MODELS) {
  for (const mode of MODES) {
    describe(`CT-2 acquisition budget (${model}, ${mode})`, () => {
      test(
        `AS-035: cold host-added acquisition ≤ ${COLD_BUDGET_MS} ms p95 (${model}, ${mode})`,
        async () => {
          const inputs = await bootInputsFor(model);
          let runs = 0;
          let previous: OpenBracket | undefined;
          let coldAcquisitions = 0;
          /** Each sample's bracket and where its audit channel stood before the timed mint. */
          const audited: { readonly bracket: OpenBracket; readonly from: number }[] = [];
          const report = await measureLatency({
            label: `AS-035 cold acquisition through invocationFor and broker.mintFor (${model}, ${mode})`,
            budgetMs: COLD_BUDGET_MS,
            warmUps: WARM_UP_ITERATIONS,
            samples: TIMED_SAMPLES,
            prepare: async () => {
              await previous?.close();
              const bracket = await openBracket(inputs, mode, ++runs);
              previous = bracket;
              audited.push({ bracket, from: bracket.audit.records.length });
              return { bracket, before: tokenEgress(bracket.fakes) };
            },
            run: async ({ bracket, before }) => {
              const minted = await bracket.minting.broker.mintFor(bracket.invocation, [CAPABILITY[mode]]);
              if (!minted.ok) throw new Error(`expected a handle, got ${minted.error.kind}`);
              const after = tokenEgress(bracket.fakes);
              if (after.realm - before.realm === 1 && after.entra - before.entra === ENTRA_STEPS[model]) coldAcquisitions += 1;
            },
          });
          await previous?.close();
          // Every sample was a real cold acquisition: one realm mint and the model's Entra steps.
          expect(coldAcquisitions).toBe(WARM_UP_ITERATIONS + TIMED_SAMPLES);
          // Every sample audited its mint as a fresh acquisition: the audit record is on the measured path.
          expect(
            audited.map(({ bracket, from }) => brokerAuditBetween(bracket, from, bracket.audit.records.length).map(mintSummary)),
          ).toEqual(oneMintRecordPerSample(WARM_UP_ITERATIONS + TIMED_SAMPLES, mode, "minted"));
          expect(report.p95Ms).toBeLessThanOrEqual(COLD_BUDGET_MS);
        },
        180_000,
      );

      test(
        `AS-035: cache hit ≤ ${HIT_BUDGET_MS} ms p95 with zero transport calls (${model}, ${mode})`,
        async () => {
          const inputs = await bootInputsFor(model);
          const bracket = await openBracket(inputs, mode, 1);
          try {
            const cold = await bracket.minting.broker.mintFor(bracket.invocation, [CAPABILITY[mode]]);
            if (!cold.ok) throw new Error(`expected a handle, got ${cold.error.kind}`);
            const before = tokenEgress(bracket.fakes);
            const graphBefore = bracket.fakes.requests.graph.length;
            /** Where the audit channel stood before each sample's timed mint. */
            const marks: number[] = [];
            const report = await measureLatency({
              label: `AS-035 cache hit through invocationFor and broker.mintFor (${model}, ${mode})`,
              budgetMs: HIT_BUDGET_MS,
              warmUps: WARM_UP_ITERATIONS,
              samples: TIMED_SAMPLES,
              prepare: () => {
                marks.push(bracket.audit.records.length);
                return bracket.invocation;
              },
              run: async (invocation) => {
                const minted = await bracket.minting.broker.mintFor(invocation, [CAPABILITY[mode]]);
                if (!minted.ok) throw new Error(`expected a handle, got ${minted.error.kind}`);
              },
            });
            expect(tokenEgress(bracket.fakes)).toEqual(before);
            expect(bracket.fakes.requests.graph.length).toBe(graphBefore);
            // Every cache hit audited its reuse: one record per sample, none dropped to meet the budget.
            expect(
              marks.map((from, i) =>
                brokerAuditBetween(bracket, from, marks[i + 1] ?? bracket.audit.records.length).map(mintSummary),
              ),
            ).toEqual(oneMintRecordPerSample(WARM_UP_ITERATIONS + TIMED_SAMPLES, mode, "cache-reuse"));
            expect(report.p95Ms).toBeLessThanOrEqual(HIT_BUDGET_MS);
          } finally {
            await bracket.close();
          }
        },
        180_000,
      );
    });
  }
}
