/**
 * The Entra GUID grammar and the only parsers of the Entra id brands and of the
 * Entra principal (`{oid, tid}`) they combine into.
 *
 * Entra compares GUIDs (8-4-4-4-12 hex) without regard to case. A parser
 * accepts either case and returns the lowercase spelling (the one Entra puts in
 * a token's `tid`), so two spellings of one id are one brand value.
 */

import { err, ok } from "@fuguejs/framework";
import type { Result } from "@fuguejs/framework";
import type {
  EntraApplicationObjectId,
  EntraClientId,
  EntraGroupId,
  EntraObjectId,
  EntraPermissionId,
  EntraPrincipal,
  EntraServicePrincipalId,
  EntraTenantId,
} from "./run-authority-contract.js";
import type { NonEmptyArray } from "./primitives.js";

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Each refusal and the brand it refuses: a parser's brand is read from its refusal, so the two cannot be mispaired. */
type EntraIdOf = {
  readonly "entra-tenant-id-invalid": EntraTenantId;
  readonly "entra-client-id-invalid": EntraClientId;
  readonly "entra-object-id-invalid": EntraObjectId;
  readonly "entra-group-id-invalid": EntraGroupId;
  readonly "entra-application-object-id-invalid": EntraApplicationObjectId;
  readonly "entra-service-principal-id-invalid": EntraServicePrincipalId;
  readonly "entra-permission-id-invalid": EntraPermissionId;
};

/** The parser of the brand `refusal` names, yielding the lowercase spelling. */
const guidParser =
  <Refusal extends keyof EntraIdOf>(refusal: Refusal) =>
  (raw: unknown): Result<EntraIdOf[Refusal], Refusal> =>
    typeof raw === "string" && GUID.test(raw) ? ok(raw.toLowerCase() as EntraIdOf[Refusal]) : err(refusal);

export const parseEntraTenantId = guidParser("entra-tenant-id-invalid");

export const parseEntraClientId = guidParser("entra-client-id-invalid");

export const parseEntraObjectId = guidParser("entra-object-id-invalid");

export const parseEntraGroupId = guidParser("entra-group-id-invalid");

export const parseEntraApplicationObjectId = guidParser("entra-application-object-id-invalid");

export const parseEntraServicePrincipalId = guidParser("entra-service-principal-id-invalid");

export const parseEntraPermissionId = guidParser("entra-permission-id-invalid");

/** A field of the Entra principal (`oid`, `tid`). */
export type EntraPrincipalField = keyof EntraPrincipal;

/**
 * The Entra principal's one parser: each field through its GUID parser, or
 * name every field that is absent or not a GUID (never its value). A
 * non-object `raw` has neither field.
 */
export const parseEntraPrincipal = (raw: unknown): Result<EntraPrincipal, NonEmptyArray<EntraPrincipalField>> => {
  const fields = typeof raw === "object" && raw !== null ? raw : {};
  const oid = parseEntraObjectId("oid" in fields ? fields.oid : undefined);
  const tid = parseEntraTenantId("tid" in fields ? fields.tid : undefined);
  if (oid.ok && tid.ok) return ok({ oid: oid.value, tid: tid.value });
  if (oid.ok) return err(["tid"]);
  return err(tid.ok ? ["oid"] : ["oid", "tid"]);
};
