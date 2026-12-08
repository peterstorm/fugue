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
 * Code rows are matched before error-string rows, and the first federation
 * code in the response decides its reason. Every row below the transient rows
 * is a settled answer, so no settled status (every 4xx but 429) is ever
 * `unreachable` (IN-2), and the client_credentials overload has no
 * re-authorization row at all, by type. Only codes are copied, never response
 * text: `TokenEndpointFailure` carries none, and the classifier mints the
 * `TransientStatus` it copies and reads each `AadstsCode` through the
 * framework's parseAadstsCode (FR-022). An `errorCodes` entry that is no
 * positive safe integer is no AADSTS code: no row reads it and no fault
 * carries it. The failure's claims challenge, already parsed by the
 * adapter (ADR-0111), is copied onto the two reauthorization-required{refused}
 * rows only (`claims?` above, `consent_required` among them), the one answer a
 * client can meet by asking the user for a token carrying it. The federation
 * rows, the AADSTS 65001/82014 consent-permission row (admin consent the
 * operator grants, which no user token can carry), the client-fault row and
 * every client_credentials row drop it.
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

/** The hops that answer a token request: every hop but the custody store. */
type TokenEndpointHop = Exclude<Hop, "custody-store">;
type StatusFailure = Extract<TokenEndpointFailure, { readonly kind: "status" }>;
type Unreachable = Extract<AppAcquisitionFault, { readonly kind: "unreachable" }>;
type FederationRejected = Extract<AppAcquisitionFault, { readonly kind: "federation-rejected" }>;
type DelegatedResponse = TokenEndpointErrorResponse<"on-behalf-of" | "refresh">;
type AppResponse = TokenEndpointErrorResponse<"client_credentials">;

// ── Transient rows (every hop and grant) ─────────────────────────────────────

/** The one TransientStatus builder: 429 or an integer 500–599. */
const transientStatusOf = (status: number): TransientStatus | undefined =>
  status === 429 || (Number.isInteger(status) && status >= 500 && status <= 599) ? (status as TransientStatus) : undefined;

/** The transient rows: unreachable for a transport failure or a transient status, else the settled status answer. */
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

/** The response's entries that parseAadstsCode reads as codes, in order; every other entry is no code. */
const aadstsCodesOf = (failure: StatusFailure): readonly AadstsCode[] =>
  failure.errorCodes.flatMap((entry) => {
    const code = parseAadstsCode(entry);
    return code === undefined ? [] : [code];
  });

/** The federation code rows: the first federation code in the response, with its reason. */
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
 * Entra refusing the request rather than the user: the client's
 * client_assertion (invalid_client, e.g. AADSTS 7000215), its right to the
 * grant (unauthorized_client, e.g. AADSTS 700016), the grant type
 * (unsupported_grant_type, e.g. AADSTS 70003), or the resource the scope names
 * (invalid_resource, e.g. AADSTS 500011, a resource principal not in the
 * tenant). Each is the host's configuration, and the assertion and identity
 * are the ones client_credentials presents, so a delegated grant answers as
 * client_credentials' Entra row does: no re-authorization by the user fixes any.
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
  if (settled.error !== undefined && CLIENT_FAULT_ERRORS.has(settled.error)) return unknownFederationRejection(codes);
  // The error-string rows (invalid_grant, interaction_required, consent_required) and IN-2's default
  // answer alike: every other settled answer is Entra refusing the delegated grant, with the claims
  // challenge Entra named, if any (ADR-0111): the only row a challenge rides on.
  return { kind: "reauthorization-required", reason: "refused", ...claimsField(settled.claims) };
};

function classify(response: AppResponse): AppAcquisitionFault;
function classify(response: DelegatedResponse): DelegatedGrantFault;
function classify(response: TokenEndpointErrorResponse<TokenEndpointGrant>): DelegatedGrantFault {
  return response.grant === "client_credentials" ? classifyApp(response) : classifyDelegated(response);
}

export const classifyTokenEndpointError: ClassifyTokenEndpointErrorFn = classify;
