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
import { custodyFailuresLogged, establishDelegation } from "../delegation-establishment.js";
import { collectLogs } from "./fixtures/log-capture.js";
import type { AgentClientId, Team } from "../../domain/auth.js";
import type { EntraIdentityRef } from "../../domain/capability-authority-contract.js";
import type {
  CustodyBinding,
  CustodyCipher,
  CustodyRead,
  DelegatedCustodyStore,
  EstablishDelegationDeps,
  HeldFor,
} from "../../domain/delegated-custody-contract.js";
import { durationOfMs, epochMsOf } from "../../domain/duration.js";
import type { HostError } from "../../domain/host-error.js";
import type {
  AdmittedRun,
  DelegatingAccess,
  DelegatingEntraLeg,
  PendingPlan,
  VerifiedDelegationGrant,
} from "../../domain/run-authority-contract.js";
import type { LogPort } from "../../ports.js";

// ── Fixtures ─────────────────────────────────────────────────────────────────

const RUN = runIdOf("run-custody-log");
const NOW = epochMsOf(1_900_000_000_000);

// The establishments and custodyBindingOf build these; the decorator reads only the run id.
const HELD = { kind: "held", sealed: { binding: { runId: RUN } } } as unknown as HeldFor;
const BINDING = { runId: RUN } as unknown as CustodyBinding;

const DUPLICATE: HostError = { kind: "internal-invariant-violated", message: "custody is already established for this run", context: {} };
const ABSENT: CustodyRead = { kind: "absent" };

const storeAnswering = (put: Awaited<ReturnType<DelegatedCustodyStore["put"]>>, get: Awaited<ReturnType<DelegatedCustodyStore["get"]>>) => ({
  put: async () => put,
  get: async () => get,
});

const throwingLog: LogPort = {
  info: () => {
    throw new Error("log down");
  },
  warn: () => {
    throw new Error("log down");
  },
  error: () => {
    throw new Error("log down");
  },
};

// ── custodyFailuresLogged ────────────────────────────────────────────────────

describe("custodyFailuresLogged — the store's dropped cause is logged at the boundary", () => {
  test("a failed put is logged as an error with the run id and the store's error kind, and handed on unchanged", async () => {
    const { logger, logs } = collectLogs();
    const custody = custodyFailuresLogged(storeAnswering(err(DUPLICATE), ok(ABSENT)), logger);
    expect(await custody.put(HELD, NOW)).toEqual(err(DUPLICATE));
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
    expect(await custody.put(HELD, NOW)).toEqual(ok(undefined));
    expect(await custody.get(BINDING)).toEqual(ok(ABSENT));
    expect(logs).toEqual([]);
  });

  test("a throwing log never makes the store call reject", async () => {
    const custody = custodyFailuresLogged(storeAnswering(err(DUPLICATE), err(DUPLICATE)), throwingLog);
    expect(await custody.put(HELD, NOW)).toEqual(err(DUPLICATE));
    expect(await custody.get(BINDING)).toEqual(err(DUPLICATE));
  });
});

// ── An empty delegating access ───────────────────────────────────────────────

describe("establishDelegation — a delegating access with no delegated capability fails closed", () => {
  test("a defect, with zero realm or Entra egress and zero custody writes", async () => {
    const egress: string[] = [];
    // accessOf never builds this: the brand promises a non-empty delegated map.
    const empty = { kind: "delegating", delegated: new Map(), app: new Map(), passThrough: new Set() } as unknown as DelegatingAccess;
    const admitted = {
      runId: RUN,
      dagId: dagIdOf("dag-empty"),
      ownerTeam: "team-a" as Team,
      plan: {
        kind: "user-delegated-pending",
        agentClientId: "agent-a" as AgentClientId,
        initiator: {},
        access: empty,
        grant: {} as VerifiedDelegationGrant,
      },
    } as unknown as AdmittedRun<PendingPlan>;
    const deps: EstablishDelegationDeps = {
      identityOf: () => ok({ model: "app-registration" } as unknown as EntraIdentityRef),
      assignedScopes: () => new Set(),
      mint: {
        mintFederationAssertion: async () => {
          egress.push("realm");
          return err({ kind: "unconfigured", why: "absent", keys: ["KEYCLOAK_AGENT_CLIENT_CREDENTIALS"] });
        },
      },
      entra: {
        acquireApp: async () => {
          egress.push("entra");
          return err({ kind: "unconfigured", why: "absent", keys: ["ENTRA_TENANT_ID"] });
        },
        establishDelegation: async () => {
          egress.push("entra");
          return err({ kind: "unconfigured", why: "absent", keys: ["ENTRA_TENANT_ID"] });
        },
        redeemDelegation: async () => {
          egress.push("entra");
          return err({ kind: "unconfigured", why: "absent", keys: ["ENTRA_TENANT_ID"] });
        },
      },
      cipher: {} as CustodyCipher,
      custody: {
        put: async () => {
          egress.push("custody");
          return ok(undefined);
        },
      },
      leg: {} as DelegatingEntraLeg,
      now: () => NOW,
    };
    const result = await establishDelegation(deps, admitted, durationOfMs(60_000));
    expect(result).toEqual(err({ kind: "custody-defect", fault: "undeclared" }));
    expect(egress).toEqual([]);
  });
});
