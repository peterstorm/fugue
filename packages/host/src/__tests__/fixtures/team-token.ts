/**
 * Team tokens for tests. The token store takes a `TeamTokenShaped` token, and
 * the auth paths refuse a bearer without that shape before any lookup
 * (ADR-0113), so a test token must carry the real shape: the `fug_` prefix and
 * the minimum length.
 */

import { ok } from "@fuguejs/framework";
import { isTeamTokenShape, markTeam, TOKEN_MIN_LENGTH, TOKEN_PREFIX, type TeamTokenShaped, type TokenGrant } from "../../domain/auth.js";
import type { TokenDigestPosture } from "../../domain/token-digest.js";
import { parseTokenStoreKeyring, type TokenStoreKeyring } from "../../domain/token-store-keyring.js";
import type { TokenStorePort } from "../../ports.js";

/** A team token of the real shape, readable by its label: `fug_<label>` padded with `0` to the minimum length. */
export const teamToken = (label: string): TeamTokenShaped => {
  const token = `${TOKEN_PREFIX}${label}`.padEnd(TOKEN_MIN_LENGTH, "0");
  if (!isTeamTokenShape(token)) throw new Error(`test team token for '${label}' does not have the team-token shape`);
  return token;
};

/** `raw` narrowed to a team token: a test's own minted token, which must already have the shape. */
export const asTeamToken = (raw: string): TeamTokenShaped => {
  if (!isTeamTokenShape(raw)) throw new Error("test token does not have the team-token shape");
  return raw;
};

/**
 * A test FUGUE_TOKEN_STORE_KEYS: one kid, test-1, with a fixed 32-byte key.
 * A production worker carries a keyring; the boot harness gives its hosts this
 * one so they boot with the posture production should (ADR-0113).
 */
export const TEST_TOKEN_STORE_KEYS = JSON.stringify({
  active: "test-1",
  keys: { "test-1": Buffer.alloc(32, 7).toString("base64") },
});

/** A token-store keyring of the given kids and key bytes, through the production parser. */
export const testKeyring = (active: string, keys: Readonly<Record<string, Uint8Array>>): TokenStoreKeyring => {
  const parsed = parseTokenStoreKeyring({
    active,
    keys: Object.fromEntries(Object.entries(keys).map(([kid, bytes]) => [kid, Buffer.from(bytes).toString("base64")])),
  });
  if (!parsed.ok) throw new Error(parsed.error);
  return parsed.value;
};

/**
 * A keyed digest posture, as production should run (ADR-0113), with legacy
 * SHA-256 records still read: what every acceptance world's token store uses.
 */
export const KEYED_TOKEN_POSTURE: TokenDigestPosture = Object.freeze({
  kind: "keyed",
  keyring: testKeyring("acceptance-1", { "acceptance-1": new Uint8Array(32).fill(3) }),
  legacyRead: true,
});

/**
 * A token store that resolves exactly the given tokens, each to its team and
 * label: what the auth paths need of a store. It stores, lists and revokes
 * nothing.
 */
export const resolvingTokenStore = (teamByToken: Readonly<Record<string, { readonly team: string; readonly label: string }>>): TokenStorePort => ({
  resolve: async (token) => {
    const entry = teamByToken[token];
    const grant: TokenGrant | null = entry === undefined ? null : { team: markTeam(entry.team), label: entry.label, createdAt: 0 };
    return ok(grant);
  },
  store: async () => ok(undefined),
  listTeams: async () => ok([]),
  revoke: async () => ok(undefined),
});

/** A store in which each tenant's team token, `teamToken(tenant.id)`, resolves to the tenant's team. */
export const tenantTokenStore = (tenants: readonly { readonly id: string; readonly team: string }[]): TokenStorePort =>
  resolvingTokenStore(Object.fromEntries(tenants.map((t) => [teamToken(t.id), { team: t.team, label: t.id }])));
