/**
 * Two edges of delegation-establishment.ts the exchange tests do not reach:
 *
 * - custodyFailuresLogged: the custody store as the establishments use it,
 *   every failed put or get logged with its run id and HostError kind before
 *   the store hop's closed fault (`unreachable{custody-store, network}`, which
 *   carries no store cause) drops it; a success logs nothing, every answer is
 *   handed on unchanged and a throwing log never rejects.
 * - a delegating access whose delegated map is empty, which its brand rules
 *   out: establishment fails closed as a defect, with zero egress, instead of
 *   trusting an unchecked non-empty cast.
 */

import { describe, expect, test } from "bun:test";
import { dagId as dagIdOf, err, ok, runId as runIdOf } from "@fuguejs/framework";
import { createCustodyCipher } from "../custody-cipher.js";
import { custodyFailuresLogged, establishDelegation } from "../delegation-establishment.js";
import { admittedCapabilityIn, entraIdentityOf } from "./fixtures/capability-authority-kit.js";
import { custodyBindingFrom, heldOf } from "./fixtures/custody-binding.js";
import { delegationDeploymentOf, pendingPlanOf } from "./fixtures/delegation-deployment.js";
import { collectLogs } from "./fixtures/log-capture.js";
import type { AgentClientId, Team } from "../../domain/auth.js";
import type { CustodyRead, DelegatedCustodyStore, EstablishDelegationDeps, HeldFor } from "../../domain/delegated-custody-contract.js";
import { durationOfMs, epochMsOf } from "../../domain/duration.js";
import type { HostError } from "../../domain/host-error.js";
import { redactSecret } from "../../domain/redacted-secret.js";
import type { AdmittedRun, DelegatingAccess, PendingPlan } from "../../domain/run-authority-contract.js";
import type { LogPort } from "../../ports.js";

// ── Fixtures ─────────────────────────────────────────────────────────────────

const RUN = runIdOf("run-custody-log");
const NOW = epochMsOf(1_900_000_000_000);
const SITES_READ = "msgraph:sites.read";

/** One delegating deployment and a pending plan it admits (fixtures/delegation-deployment.ts). */
const DEPLOYMENT = delegationDeploymentOf({
  tenant: "00000000-0000-4000-8000-0000000000aa",
  agent: "agent-a" as AgentClientId,
  agentApp: "11111111-1111-4111-8111-111111111111",
  maxSec: 3600,
  delegated: { [SITES_READ]: "graph" },
});
const PLAN = pendingPlanOf(DEPLOYMENT, {
  sub: "realm-user-1",
  oid: "00000000-0000-4000-8000-000000000001",
  requirements: [admittedCapabilityIn(DEPLOYMENT.catalog, SITES_READ)],
  token: "user-token-custody-log",
  nowMs: NOW,
});

// custodyBindingOf's binding for RUN, and the establish successor of a credential sealed under it.
const BINDING = custodyBindingFrom({ run: RUN, expiresAtMs: NOW + 3_600_000 });
const heldUnderBinding = async (): Promise<HeldFor> =>
  heldOf(await createCustodyCipher(DEPLOYMENT.leg.delegation.keys).seal(BINDING, redactSecret("refresh-sentinel")), NOW);

const DUPLICATE: HostError = { kind: "internal-invariant-violated", message: "custody is already established for this run", context: {} };
const ABSENT: CustodyRead = { kind: "absent" };

const storeAnswering = (put: Awaited<ReturnType<DelegatedCustodyStore["put"]>>, get: Awaited<ReturnType<DelegatedCustodyStore["get"]>>) => ({
  put: async () => put,
  get: async () => get,
});

const logDown = (): never => {
  throw new Error("log down");
};
const throwingLog: LogPort = { info: logDown, warn: logDown, error: logDown };

// ── custodyFailuresLogged ────────────────────────────────────────────────────

describe("custodyFailuresLogged — the store's dropped cause is logged at the boundary", () => {
  test("a failed put is logged as an error with the run id and the store's error kind, and handed on unchanged", async () => {
    const { logger, logs } = collectLogs();
    const custody = custodyFailuresLogged(storeAnswering(err(DUPLICATE), ok(ABSENT)), logger);
    expect(await custody.put(await heldUnderBinding(), NOW)).toEqual(err(DUPLICATE));
    expect(logs).toEqual([
      { level: "error", msg: "custody-establish-write-failed", data: { runId: RUN, error: "internal-invariant-violated" } },
    ]);
  });

  test("a failed get is logged as a warning with the run id and the store's error kind, and handed on unchanged", async () => {
    const { logger, logs } = collectLogs();
    const unavailable: HostError = { kind: "redis-unavailable", operation: "get" };
    const custody = custodyFailuresLogged(storeAnswering(ok(undefined), err(unavailable)), logger);
    expect(await custody.get(BINDING)).toEqual(err(unavailable));
    expect(logs).toEqual([{ level: "warn", msg: "custody-reestablish-read-failed", data: { runId: RUN, error: unavailable.kind } }]);
  });

  test("a store that answers logs nothing and its answers pass through", async () => {
    const { logger, logs } = collectLogs();
    const custody = custodyFailuresLogged(storeAnswering(ok(undefined), ok(ABSENT)), logger);
    expect(await custody.put(await heldUnderBinding(), NOW)).toEqual(ok(undefined));
    expect(await custody.get(BINDING)).toEqual(ok(ABSENT));
    expect(logs).toEqual([]);
  });

  test("a throwing log never makes the store call reject", async () => {
    const custody = custodyFailuresLogged(storeAnswering(err(DUPLICATE), err(DUPLICATE)), throwingLog);
    expect(await custody.put(await heldUnderBinding(), NOW)).toEqual(err(DUPLICATE));
    expect(await custody.get(BINDING)).toEqual(err(DUPLICATE));
  });
});

// ── An empty delegating access ───────────────────────────────────────────────

describe("establishDelegation — a delegating access with no delegated capability fails closed", () => {
  test("a defect, with zero realm or Entra egress and zero custody writes", async () => {
    const egress: string[] = [];
    // accessOf never builds this: the type promises a non-empty delegated map. The
    // admitted plan's own access with its delegated map emptied is the row's one forgery.
    const empty: DelegatingAccess = { ...PLAN.access, delegated: new Map() as unknown as DelegatingAccess["delegated"] };
    // admitRunAuthority, the AdmittedRun brand's one builder, is the shell around the two passes PLAN ran.
    const admitted = { runId: RUN, dagId: dagIdOf("dag-empty"), ownerTeam: "team-a" as Team, plan: { ...PLAN, access: empty } } as AdmittedRun<PendingPlan>;
    /** Every Entra hop records its egress and refuses: the tenant is dark. */
    const entraDark = async () => {
      egress.push("entra");
      return err({ kind: "unconfigured", why: "absent", keys: ["ENTRA_TENANT_ID"] } as const);
    };
    const deps: EstablishDelegationDeps = {
      identityOf: () => ok(entraIdentityOf(DEPLOYMENT.spec.agentApp)),
      assignedScopes: () => new Set(),
      mint: {
        mintFederationAssertion: async () => {
          egress.push("realm");
          return err({ kind: "unconfigured", why: "absent", keys: ["KEYCLOAK_AGENT_CLIENT_CREDENTIALS"] });
        },
      },
      entra: { acquireApp: entraDark, establishDelegation: entraDark, redeemDelegation: entraDark },
      cipher: createCustodyCipher(DEPLOYMENT.leg.delegation.keys),
      custody: {
        put: async () => {
          egress.push("custody");
          return ok(undefined);
        },
      },
      leg: DEPLOYMENT.leg,
      now: () => NOW,
    };
    const result = await establishDelegation(deps, admitted, durationOfMs(60_000));
    expect(result).toEqual(err({ kind: "custody-defect", fault: "undeclared" }));
    expect(egress).toEqual([]);
  });
});
