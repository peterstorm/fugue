/**
 * Test-only custody values: the one place the domain suites forge the custody
 * brands (CustodyBinding, SealedFor, HeldFor, Reestablished) and build the
 * values the store and the establishment would hand the custody rules
 * (HeldRead, BoundAuthority).
 *
 * Each value goes through its production builder where one is pure and
 * reachable (readCustody for a HeldRead, boundAuthorityOf for a
 * BoundAuthority, accessOf for its access, the Entra and agent-client
 * parsers for every id). Where the builder is out of reach (custodyBindingOf
 * needs a bound authority, CustodyCipher.seal is async crypto) or would refuse
 * the value a test needs (transitionCustody's guards, parseReestablished's
 * check), the cast is that builder's twin over Unbranded<...>, so a field the
 * contract adds or retypes fails to compile here. The one documented exception
 * to the parsed ids is forgedBindingOf, for the AAD-encoding probes.
 */

import { nodeId, runId as runIdOf, type RunId } from "@fuguejs/framework";
import { match } from "ts-pattern";
import type { AgentClientId } from "../../auth.js";
import { boundAuthorityOf } from "../../bound-authority.js";
import type {
  CustodyBinding,
  HeldFor,
  HeldRead,
  Reestablished,
  SealedFor,
  SealedRefreshCredential,
} from "../../delegated-custody-contract.js";
import { epochMsOf } from "../../duration.js";
import { readCustody } from "../../port/delegated-custody-store.js";
import { accessOf, type Unbranded } from "../../run-authority.js";
import type {
  BoundAuthority,
  DelegatingAccess,
  DelegationWindow,
  EntraObjectId,
  EntraPrincipal,
  EntraTenantId,
  UserDelegatedAuthority,
} from "../../run-authority-contract.js";
import { agentClientIdOf, catalogScope, entraObject, entraTenant, realmSubjectOf, unwrap } from "../fixtures.js";

// ── Ids ──────────────────────────────────────────────────────────────────────

/** The GUID whose last group is `n` in hex, under `prefix`. */
const guidOf = (n: number, prefix = "00000000"): string => `${prefix}-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;

const FIXTURE_TENANT = entraTenant(guidOf(0xaa));

/** Person `n`'s Entra principal: a distinct oid per `n`, one shared tenant. */
export const principalOf = (n: number): EntraPrincipal => ({ oid: entraObject(guidOf(n)), tid: FIXTURE_TENANT });

// ── The binding and the sealed credential ────────────────────────────────────

/** The sealed bytes every fixture credential carries: base64url, as the store's grammar takes them. */
export const SEALED_CREDENTIAL: SealedRefreshCredential = { kid: "k1", iv: "aXY", ciphertext: "Y2lwaGVy" };

/** custodyBindingOf's twin over its four fields. */
const brandBinding = (binding: Unbranded<CustodyBinding>): CustodyBinding => binding as CustodyBinding;

/** A binding of run `id` for person 1 under agent-a, expiring at `expiresAtMs`: the custody rules read only runId and expiresAtMs. */
export const bindingOf = (expiresAtMs: number, id = "run-1"): CustodyBinding =>
  brandBinding({ runId: runIdOf(id), agentClientId: agentClientIdOf("agent-a"), entra: principalOf(1), expiresAtMs: epochMsOf(expiresAtMs) });

/**
 * UNSAFE: a binding whose ids are any string, branded without their parsers.
 * It exists only for the AAD-encoding probes, which must show the AAD stays
 * injective even over ids no parser would produce (the encoding's own quote,
 * backslash, comma and colon). Never use it where a value stands for a
 * production binding.
 */
export const forgedBindingOf = (forged: {
  readonly runId: string;
  readonly agentClientId: string;
  readonly oid: string;
  readonly tid: string;
  readonly expiresAtMs: number;
}): CustodyBinding =>
  brandBinding({
    runId: forged.runId as RunId,
    agentClientId: forged.agentClientId as AgentClientId,
    entra: { oid: forged.oid as EntraObjectId, tid: forged.tid as EntraTenantId },
    expiresAtMs: epochMsOf(forged.expiresAtMs),
  });

/** CustodyCipher.seal's twin: the fixture ciphertext, sealed under `binding`. */
export const sealedFor = (binding: CustodyBinding): SealedFor => brandSealed({ binding, credential: SEALED_CREDENTIAL });

const brandSealed = (sealed: Unbranded<SealedFor>): SealedFor => sealed as SealedFor;

/**
 * transitionCustody's held successor, unguarded: for a rule that takes a
 * HeldFor whatever its TTL (a test of a guard builds one through
 * transitionCustody itself).
 */
export const heldForOf = (sealed: SealedFor): HeldFor => brandHeld({ kind: "held", sealed });

const brandHeld = (held: Unbranded<HeldFor>): HeldFor => held as HeldFor;

/**
 * reestablishDelegation's Reestablished, unchecked: `held` may be sealed under
 * a binding other than `bound`'s, the case parseReestablished refuses and a
 * downstream check must refuse again.
 */
export const reestablishedOf = (bound: BoundAuthority<UserDelegatedAuthority>, held: HeldFor): Reestablished =>
  brandReestablished({ bound, held });

const brandReestablished = (reestablished: Unbranded<Reestablished>): Reestablished => reestablished as Reestablished;

/** The store's get of a held record under `binding`, through the one HeldRead builder (readCustody) over the bytes a put writes. */
export const heldReadOf = (binding: CustodyBinding, kid = SEALED_CREDENTIAL.kid): HeldRead => {
  const read = unwrap(readCustody(binding, JSON.stringify({ kind: "held", sealed: { ...SEALED_CREDENTIAL, kid } })));
  if (read.kind !== "held") throw new Error(`fixture: a held record read back ${read.kind}`);
  return read;
};

// ── One binding field changed ────────────────────────────────────────────────

export type BindingField = "runId" | "agentClientId" | "oid" | "tid" | "expiresAtMs";
export const BINDING_FIELDS: readonly BindingField[] = ["runId", "agentClientId", "oid", "tid", "expiresAtMs"];

/** A GUID other than `current`, chosen by `n` under `prefix`. */
const otherGuid = (current: string, n: number, prefix: string): string => {
  const candidate = guidOf(n, prefix);
  return candidate === current ? guidOf(n + 1, prefix) : candidate;
};

/** `b` with exactly `field` changed (n ≥ 1); every other field, and every id's grammar, kept. */
export const perturbed = (b: CustodyBinding, field: BindingField, n: number): CustodyBinding => {
  const { runId, agentClientId, entra, expiresAtMs } = b;
  const fields = { runId, agentClientId, entra, expiresAtMs };
  return brandBinding(
    match(field)
      .with("runId", () => ({ ...fields, runId: runIdOf(`${runId}-${n}`) }))
      .with("agentClientId", () => ({ ...fields, agentClientId: agentClientIdOf(`${agentClientId}-${n}`) }))
      .with("oid", () => ({ ...fields, entra: { ...entra, oid: entraObject(otherGuid(entra.oid, n, "0b0b0b0b")) } }))
      .with("tid", () => ({ ...fields, entra: { ...entra, tid: entraTenant(otherGuid(entra.tid, n, "0c0c0c0c")) } }))
      .with("expiresAtMs", () => ({ ...fields, expiresAtMs: epochMsOf(expiresAtMs + (n % 2 === 0 ? n : -n)) }))
      .exhaustive(),
  );
};

// ── The bound authority ──────────────────────────────────────────────────────

/** A delegating access as pass 1 resolves one: a single delegated requirement. The custody rules never read it. */
const DELEGATING_ACCESS: DelegatingAccess = (() => {
  const access = accessOf([{ nodeId: nodeId("read"), scope: catalogScope("msgraph:mail.send", "delegated", "graph") }]);
  if (access.kind !== "delegating") throw new Error("fixture: a delegated requirement resolved no delegating access");
  return access;
})();

/**
 * A BoundAuthority as establishDelegation builds one, through boundAuthorityOf:
 * run `id` (run-1), agent `agent` (agent-a), person `person` (1), and the
 * window the caller opened with the real openDelegationWindow.
 */
export const boundOf = (args: {
  readonly id?: string;
  readonly agent?: string;
  readonly person?: number;
  readonly delegation: DelegationWindow;
}): BoundAuthority<UserDelegatedAuthority> =>
  boundAuthorityOf({
    runId: runIdOf(args.id ?? "run-1"),
    authority: {
      kind: "user-delegated",
      agentClientId: agentClientIdOf(args.agent ?? "agent-a"),
      initiator: { realmSub: realmSubjectOf("realm-user-1"), entra: principalOf(args.person ?? 1) },
      access: DELEGATING_ACCESS,
      delegation: args.delegation,
    },
  });
