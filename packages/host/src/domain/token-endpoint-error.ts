/**
 * classifyTokenEndpointError — the only reading of a realm or Entra
 * token-endpoint error response (AD-8, IN-2). Pure, one table, imported by
 * both HTTP adapters, which classify nothing themselves.
 *
 * The table, matched top to bottom:
 *
 *   any hop, any grant   429, 5xx                    unreachable{cause: status}
 *                        timeout, network            unreachable{cause}
 *   realm                invalid_scope               grant-missing{the requested grants}
 *                        default                     unconfigured{KEYCLOAK_AGENT_CLIENT_CREDENTIALS, rejected}
 *   entra, any grant     AADSTS 700211               federation-rejected{issuer}
 *                        AADSTS 700212               federation-rejected{audience}
 *                        AADSTS 700213               federation-rejected{subject}
 *                        AADSTS 70021                federation-rejected{unknown}
 *   entra, on-behalf-of  AADSTS 65001, 82014         unconfigured{delegated-permission-consent, rejected} (D8 b)
 *   or refresh
 *   entra, refresh       AADSTS 7000110              reauthorization-required{refused, claims?} (ADR-0133)
 *   entra, on-behalf-of  invalid_client,             federation-rejected{unknown}, the first AADSTS
 *   or refresh           unauthorized_client,        code riding along: client_credentials' Entra row
 *                        unsupported_grant_type,
 *                        invalid_resource
 *   entra, on-behalf-of  invalid_grant,              reauthorization-required{refused, claims?} (D8 d)
 *   or refresh           interaction_required,
 *                        consent_required
 *                        default                     reauthorization-required{refused, claims?}
 *   entra, client_creds  default                     federation-rejected{unknown}
 *
 * Code rows are matched before error-string rows; the first federation code
 * decides its reason. No settled status (every 4xx but 429) is ever
 * `unreachable` (IN-2). Only codes are copied, never response text (FR-022);
 * an `errorCodes` entry that is no positive safe integer is ignored. The
 * claims challenge (ADR-0111) rides only on the reauthorization-required rows,
 * the one answer a user token can meet; the consent row is admin consent the
 * operator grants.
 */

import { claimsField, parseAadstsCode } from "@fuguejs/framework";
import { match } from "ts-pattern";
import type {
  AadstsCode,
  AppAcquisitionFault,
  ClassifyTokenEndpointErrorFn,
  DelegatedGrantFault,
  FederationRejectionReason,
  Hop,
  OAuthErrorCode,
  TokenEndpointErrorResponse,
  TokenEndpointFailure,
  TokenEndpointGrant,
  TransientStatus,
} from "./capability-authority-contract.js";

type TokenEndpointHop = Exclude<Hop, "custody-store">;
type StatusFailure = Extract<TokenEndpointFailure, { readonly kind: "status" }>;
type Unreachable = Extract<AppAcquisitionFault, { readonly kind: "unreachable" }>;
type FederationRejected = Extract<AppAcquisitionFault, { readonly kind: "federation-rejected" }>;
type DelegatedResponse = TokenEndpointErrorResponse<"on-behalf-of" | "refresh">;
type AppResponse = TokenEndpointErrorResponse<"client_credentials">;

// ── Transient rows (every hop and grant) ─────────────────────────────────────

const transientStatusOf = (status: number): TransientStatus | undefined =>
  status === 429 || (Number.isInteger(status) && status >= 500 && status <= 599) ? (status as TransientStatus) : undefined;

const transientRows = (hop: TokenEndpointHop, failure: TokenEndpointFailure): Unreachable | StatusFailure =>
  match(failure)
    .with({ kind: "timeout" }, (): Unreachable => ({ kind: "unreachable", hop, cause: { kind: "timeout" } }))
    .with({ kind: "network" }, (): Unreachable => ({ kind: "unreachable", hop, cause: { kind: "network" } }))
    .with({ kind: "status" }, (settled): Unreachable | StatusFailure => {
      const status = transientStatusOf(settled.status);
      return status === undefined ? settled : { kind: "unreachable", hop, cause: { kind: "status", status } };
    })
    .exhaustive();

// ── Entra code rows ──────────────────────────────────────────────────────────

const FEDERATION_REJECTIONS: ReadonlyMap<number, FederationRejectionReason> = new Map([
  [700211, "issuer"],
  [700212, "audience"],
  [700213, "subject"],
  [70021, "unknown"],
]);

/** Missing admin consent of the blueprint's delegated permissions (D8 b). */
const CONSENT_CODES: ReadonlySet<number> = new Set([65001, 82014]);

/**
 * Entra refusing a refresh credential that was issued to another client. Not in
 * Microsoft's published table; observed live when an agent's Entra identity, or
 * the identity model, changed while the run was parked (ADR-0133).
 */
const ISSUED_TO_ANOTHER_CLIENT = 7000110;

const aadstsCodesOf = (failure: StatusFailure): readonly AadstsCode[] =>
  failure.errorCodes.flatMap((entry) => {
    const code = parseAadstsCode(entry);
    return code === undefined ? [] : [code];
  });

const federationRejectionOf = (codes: readonly AadstsCode[]): FederationRejected | undefined => {
  for (const aadsts of codes) {
    const reason = FEDERATION_REJECTIONS.get(aadsts);
    if (reason !== undefined) return { kind: "federation-rejected", reason, aadsts };
  }
  return undefined;
};

/** IN-2's federation default: the first AADSTS code, if any, rides along for audit. */
const unknownFederationRejection = ([first]: readonly AadstsCode[]): FederationRejected =>
  first === undefined ? { kind: "federation-rejected", reason: "unknown" } : { kind: "federation-rejected", reason: "unknown", aadsts: first };

// ── Per-grant tables ─────────────────────────────────────────────────────────

const classifyApp = (response: AppResponse): AppAcquisitionFault => {
  const settled = transientRows(response.hop, response.failure);
  if (settled.kind === "unreachable") return settled;
  if (response.hop === "realm") {
    return settled.error === "invalid_scope"
      ? { kind: "grant-missing", grants: response.requested }
      : { kind: "unconfigured", why: "rejected", keys: ["KEYCLOAK_AGENT_CLIENT_CREDENTIALS"] };
  }
  const codes = aadstsCodesOf(settled);
  return federationRejectionOf(codes) ?? unknownFederationRejection(codes);
};

/**
 * Entra refusing the client rather than the user (e.g. AADSTS 7000215, 700016,
 * 70003, 500011): host configuration, so a delegated grant answers as
 * client_credentials does; no user re-authorization fixes any. The exception is
 * ISSUED_TO_ANOTHER_CLIENT on a refresh, which arrives as invalid_client but
 * faults the stored credential.
 */
const CLIENT_FAULT_ERRORS: ReadonlySet<OAuthErrorCode> = new Set([
  "invalid_client",
  "unauthorized_client",
  "unsupported_grant_type",
  "invalid_resource",
]);

const classifyDelegated = (response: DelegatedResponse): DelegatedGrantFault => {
  const settled = transientRows(response.hop, response.failure);
  if (settled.kind === "unreachable") return settled;
  const codes = aadstsCodesOf(settled);
  const federation = federationRejectionOf(codes);
  if (federation !== undefined) return federation;
  // A consent gap on either grant is the operator's to fix: a refresh asks for a capability's own
  // permissions (ADR 0106), so the agent lacking consent for them is no refusal a re-authorization ends.
  if (codes.some((c) => CONSENT_CODES.has(c))) {
    return { kind: "unconfigured", why: "rejected", keys: ["delegated-permission-consent"] };
  }
  // `invalid_client` by its error string, but the client is sound and the custody is the old
  // identity's: a re-authorization exchanges a new user token as the current one (ADR-0133).
  const heldForAnotherClient = response.grant === "refresh" && codes.some((c) => c === ISSUED_TO_ANOTHER_CLIENT);
  if (!heldForAnotherClient && settled.error !== undefined && CLIENT_FAULT_ERRORS.has(settled.error)) return unknownFederationRejection(codes);
  // Every other settled answer (invalid_grant, interaction_required, consent_required, IN-2's
  // default) is Entra refusing the delegated grant, with its claims challenge if any (ADR-0111).
  return { kind: "reauthorization-required", reason: "refused", ...claimsField(settled.claims) };
};

function classify(response: AppResponse): AppAcquisitionFault;
function classify(response: DelegatedResponse): DelegatedGrantFault;
function classify(response: TokenEndpointErrorResponse<TokenEndpointGrant>): DelegatedGrantFault {
  return response.grant === "client_credentials" ? classifyApp(response) : classifyDelegated(response);
}

export const classifyTokenEndpointError: ClassifyTokenEndpointErrorFn = classify;
