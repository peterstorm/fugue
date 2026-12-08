/**
 * Custody bindings and held custody for the custody adapter tests, each built
 * through its production builder, so a fixture cannot drift from the shape
 * or the guard those builders enforce:
 *
 *   - a user-delegated BoundAuthority (boundAuthorityOf), its access built by
 *     admission over the kit's catalog and its window by parseDelegationWindow
 *     with both instants at the binding's expiry;
 *   - a CustodyBinding: custodyBindingOf over that BoundAuthority;
 *   - a HeldFor: transitionCustody's establish successor (LC-1's guard) for a
 *     credential already sealed under its binding;
 *   - a TenantId: the tenant-id parser.
 *
 * Only the ids are cast, as swap protection for values the tests choose: the
 * cipher authenticates any run id or agent id, valid as an id or not.
 */

import type { RunId } from "@fuguejs/framework";
import type { AgentClientId } from "../../../domain/auth.js";
import { boundAuthorityOf } from "../../../domain/bound-authority.js";
import type { CustodyBinding, HeldFor, SealedFor } from "../../../domain/delegated-custody-contract.js";
import { custodyBindingOf, parseDelegationWindow, transitionCustody } from "../../../domain/delegated-custody.js";
import { parseCustodySeconds } from "../../../domain/__tests__/fixtures/custody-seconds.js";
import { epochMsOf } from "../../../domain/duration.js";
import type {
  BoundAuthority,
  EntraObjectId,
  EntraTenantId,
  EpochMs,
  RealmSubject,
  UserDelegatedAuthority,
} from "../../../domain/run-authority-contract.js";
import { tenantId, type TenantId } from "../../../domain/tenant-id.js";
import { delegatingAccessFor, SITES_READ, unwrap } from "./capability-authority-kit.js";

/** The five values a custody binding authenticates. */
export type CustodyBindingFields = {
  readonly run: string;
  readonly agentClientId: string;
  readonly oid: string;
  readonly tid: string;
  readonly expiresAtMs: number;
};

export const CUSTODY_BINDING_FIELDS: CustodyBindingFields = {
  run: "run-0001",
  agentClientId: "agent-mail",
  oid: "00000000-0000-0000-0000-00000000a11c",
  tid: "00000000-0000-0000-0000-0000000071d0",
  expiresAtMs: 1_800_000_000_000,
};

/** A delegated run's authority bound with `fields` (CUSTODY_BINDING_FIELDS where omitted), its custody expiry and run deadline both `expiresAtMs`. */
export const custodyBoundFrom = (fields: Partial<CustodyBindingFields> = {}): BoundAuthority<UserDelegatedAuthority> => {
  const { run, agentClientId, oid, tid, expiresAtMs } = { ...CUSTODY_BINDING_FIELDS, ...fields };
  return boundAuthorityOf<UserDelegatedAuthority>({
    runId: run as RunId,
    authority: {
      kind: "user-delegated",
      agentClientId: agentClientId as AgentClientId,
      initiator: { realmSub: "custody-fixture-user" as RealmSubject, entra: { oid: oid as EntraObjectId, tid: tid as EntraTenantId } },
      access: delegatingAccessFor([SITES_READ]),
      delegation: unwrap(parseDelegationWindow({ runDeadlineMs: expiresAtMs, custodyExpiresAtMs: expiresAtMs }), "delegation window"),
    },
  });
};

/** custodyBindingOf over custodyBoundFrom(fields). */
export const custodyBindingFrom = (fields: Partial<CustodyBindingFields> = {}): CustodyBinding => custodyBindingOf(custodyBoundFrom(fields));

/** The five fields of `binding`, to vary one of them. */
export const custodyBindingFieldsOf = (binding: CustodyBinding): CustodyBindingFields => ({
  run: binding.runId,
  agentClientId: binding.agentClientId,
  oid: binding.entra.oid,
  tid: binding.entra.tid,
  expiresAtMs: binding.expiresAtMs,
});

/** config.ts's HITL_RUN_TTL_SEC default: the run record's retention, which custody never outlives. */
export const HITL_RUN_TTL_SEC = 604_800;

const HOUR_MS = 3_600_000;

/**
 * transitionCustody's establish successor for `sealed`, established at `nowMs`
 * (an hour before the binding's expiry by default) under a custody cap within
 * a run TTL, both HITL_RUN_TTL_SEC by default.
 */
export const heldOf = (
  sealed: SealedFor,
  nowMs: EpochMs = epochMsOf(sealed.binding.expiresAtMs - HOUR_MS),
  capSec = HITL_RUN_TTL_SEC,
  runTtlSec = HITL_RUN_TTL_SEC,
): HeldFor => {
  const cap = unwrap(parseCustodySeconds(capSec, runTtlSec), `cap ${capSec} over run TTL ${runTtlSec}`);
  return unwrap(transitionCustody({ kind: "absent" }, { kind: "establish", sealed, nowMs, cap }), "establish");
};

/** A TenantId through the tenant-id parser. */
export const tenantOf = (raw: string): TenantId => unwrap(tenantId(raw), `tenant "${raw}"`);
