/**
 * The Dynamics org host (DYNAMICS_ORG_HOST): the grammar of the per-org
 * Dataverse host a `dynamics` capability's audience and Web API base are built
 * from (`https://<host>`, FR-042), and the only DynamicsOrgHost builder. Pure,
 * a leaf: config's parse of the key and the capability gate both read the host
 * through it, and neither depends on the other.
 *
 * A host is a bare DNS host name (RFC 1123): dot-separated labels of letters,
 * digits and inner hyphens, 1–63 characters each, at most 253 in all. Nothing
 * else is one: a blank, padded, schemed, pathed or ported value would make the
 * audience something other than `https://<host>`, so it is refused, never
 * trimmed or repaired.
 */

import { err, ok, type Result } from "@fuguejs/framework";
import type { Brand } from "./run-authority-contract.js";

/** A bare DNS host name; built only by parseDynamicsOrgHost. */
export type DynamicsOrgHost = Brand<string, "DynamicsOrgHost">;

/** Why a value is not a host name. A host is no secret, so the refusal carries it. */
export type DynamicsOrgHostRefusal = { readonly kind: "dynamics-org-host-invalid"; readonly raw: string };

const LABEL = "[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?";
const HOST_NAME = new RegExp(`^${LABEL}(?:\\.${LABEL})*$`);
const MAX_HOST_NAME_LENGTH = 253;

/** The only DynamicsOrgHost builder: a bare DNS host name, unchanged. */
export const parseDynamicsOrgHost = (raw: string): Result<DynamicsOrgHost, DynamicsOrgHostRefusal> =>
  raw.length <= MAX_HOST_NAME_LENGTH && HOST_NAME.test(raw)
    ? ok(raw as DynamicsOrgHost)
    : err({ kind: "dynamics-org-host-invalid", raw });

/**
 * A configured host read where the contracts type it as a plain string
 * (CapabilityAuthorityDeps', EstablishmentGate's `dynamicsOrgHost`): the host,
 * or `undefined` when it is unset or not a host name. Config refuses the
 * latter at boot; from any other caller it reads as unset, never as an audience.
 */
export const dynamicsOrgHostOf = (host: string | undefined): DynamicsOrgHost | undefined => {
  if (host === undefined) return undefined;
  const parsed = parseDynamicsOrgHost(host);
  return parsed.ok ? parsed.value : undefined;
};
