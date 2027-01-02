/**
 * The CDRator / Oister `authedHttp` capability (host boot): maps the validated
 * `CDRATOR_*` config into the API-agnostic `@fuguejs/http-auth` factory (FR-060).
 * Returns `undefined` when CDRATOR_URL is unset. Credentials flow only from
 * config into the factory and are never logged (NFR-010).
 *
 * @satisfies FR-060, NFR-010
 */

import { createHttpAuthAdapter } from "@fuguejs/http-auth";
import type { CapabilityHandle } from "@fuguejs/framework";
import type { HostConfig } from "../domain/config.js";

/** Pure: the token is minted by the handle's `connect()` at boot. `fetchOverride` is a test seam. */
export const buildCdratorCapability = (
  config: HostConfig,
  fetchOverride?: import("@fuguejs/http-auth").FetchLike,
): CapabilityHandle<"authedHttp"> | undefined => {
  // HostConfigSchema's superRefine guarantees the fields each branch reads.
  if (config.CDRATOR_URL === undefined) return undefined;

  const brandKey = config.CDRATOR_BRAND_KEY!;

  // HTTP Basic on the token request: the client's authentication under
  // client_credentials, optional hardening under operator_password.
  const basicAuth =
    config.CDRATOR_CLIENT_ID !== undefined && config.CDRATOR_CLIENT_SECRET !== undefined
      ? { basicAuth: { username: config.CDRATOR_CLIENT_ID, password: config.CDRATOR_CLIENT_SECRET } }
      : {};

  // client_credentials carries no resource-owner credentials, only the brand key
  // and the optional operator Rator scopes account access by; operator_password
  // is the legacy resource-owner grant.
  const auth =
    config.CDRATOR_GRANT_TYPE === "client_credentials"
      ? {
          tokenUrl: config.CDRATOR_AUTH_URL!,
          grantType: "client_credentials",
          params: {
            brand_key: brandKey,
            ...(config.CDRATOR_OPERATOR !== undefined ? { operator: config.CDRATOR_OPERATOR } : {}),
          },
          ...basicAuth,
        }
      : {
          tokenUrl: config.CDRATOR_AUTH_URL!,
          grantType: "operator_password",
          params: { brand_key: brandKey },
          ...basicAuth,
          credentials: {
            username: config.CDRATOR_USERNAME!,
            password: config.CDRATOR_PASSWORD!,
          },
        };

  return createHttpAuthAdapter({
    baseUrl: config.CDRATOR_URL,
    // CDRator matches X-RATOR-brand-key case-sensitively: lowercase 404s, `OISTER`
    // resolves (verified live 2026-06-26). The token's `brand_key` form field is
    // case-insensitive and stays as configured.
    //
    // Accept-Language "DK" is the market code the API keys off, not a BCP-47 tag:
    // do not "correct" it to `da`.
    defaultHeaders: {
      "X-RATOR-brand-key": brandKey.toUpperCase(),
      "Accept-Language": "DK",
    },
    auth,
    ...(fetchOverride ? { fetch: fetchOverride } : {}),
  });
};
