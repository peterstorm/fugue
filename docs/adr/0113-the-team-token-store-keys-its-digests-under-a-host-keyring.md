# ADR-0113: The team-token store keys its digests under a host keyring, per tenant, and migrates old records on use

## Status
Accepted (2026-12-07). Closes issue #92. Supersedes the token-store paragraph of [ADR-0112](0112-a-runs-failure-tells-its-caller-only-what-its-class-allows.md) ("The token store stays plain SHA-256; an HMAC is a considered follow-up"). Leaves the store's tenant key prefixes, its team index and the per-tenant Redis ACL ([ADR-0067](0067-per-tenant-redis-acl-isolation.md)) unchanged. Amended 2027-01-02 (#238): `TokenStorePort.seedDigest` seeds a pre-hashed digest named by the declarative bootstrap.

## Context

A team bearer token (`fug_…`, 32 random bytes) is never stored. The store keeps a digest of it as a Redis key, `fugue:<tenant>:tokens:<digest>`, holding the team's grant (team, label, creation time), and a team record, `fugue:<tenant>:teams:<team>`, naming that digest so revocation can find it.

Until now the digest was the unsalted SHA-256 hex of the token. A token carries 256 bits of randomness, so a digest cannot be reversed by an offline search, and a salt would add nothing against that. But anyone who can read Redis can read every digest and its grant, and can confirm that a token they already hold belongs to a team: they hash it and look. The same token hashes to the same digest in every tenant's store and in the supervisor's platform store, so digests can also be compared across tenants.

For a multi-tenant production deployment, where Redis readability is a real threat (a leaked dump, a backup, an over-broad ACL), the store's readability should depend on a host secret.

Four constraints shaped the design:

- **The host never holds raw tokens.** An existing record cannot be re-keyed; it can only be re-keyed when its token is next presented.
- **The per-tenant Redis ACL denies Lua** (`@scripting`, `packages/host/src/supervisor/secrets/redis-acl.ts`). Anything atomic is a WATCH/MULTI/EXEC transaction.
- **Revocation must stay sound under concurrency.** A record moved to a new digest while a revoke runs must not leave a live token behind.
- **Rotating the key must not need a mass re-issue.**

## Options Considered

**The key's shape:**
1. **One key variable, plus a second for the previous key during a rotation.** Two variables whose legal combinations (previous without current, previous equal to current) are checked, not typed. A third key in flight has nowhere to go.
2. **A keyring, `FUGUE_TOKEN_STORE_KEYS`, in the custody keyring's grammar.** `{ "active": "<kid>", "keys": { "<kid>": "<base64 32 bytes>" } }`. Every kid's key is read and the active one is written. Rotation adds a kid and switches `active`. The parse mints one frozen value whose invariants (every key 32 bytes, `active` one of the kids, every kid safe inside a Redis key) cannot be broken afterwards.

**One key for every store, or one per tenant:**
1. **The configured key directly.** A token seeded into the platform store and its tenant's store gets the same digest in both. Digests from two tenants' stores can be compared.
2. **A key derived per tenant, HKDF-SHA256(key, info = `fugue-token-store|<tenant>`).** Each store's digests are its own. The derivation is pure and cheap, so no derived key is cached.

**Where hashing happens:**
1. **Callers hash, then hand the store a digest (as today).** All four callers (the auth middleware, the supervisor's authentication, the admin team handler, bootstrap) would need the keyring and the tenant, and a caller could hand one store a digest computed for another.
2. **The store takes the token.** `resolve(token)` and `store(team, token, grant)`. The digest scheme, the keyring, the tenant derivation, dual read and migration live behind the port. No caller holds key material.

**Migrating records that already exist:**
1. **A one-shot re-issue of every team token.** Every consumer must be redeployed with a new token at once.
2. **Dual read, migrate on use.** A lookup reads every digest the store can read. A hit on anything but the active digest moves the record to the active digest in one guarded transaction. Tokens nobody presents stay on the old digest until they are rotated or revoked, and a boot census counts them.

**When no keyring is configured:**
1. **Refuse to boot in multi-tenant mode.** Every existing deployment would stop at the upgrade until an operator adds a secret.
2. **Keep the SHA-256 store, and say so at every boot.** The posture is logged (a warning for the supervisor and its workers, information on a single-tenant host), and the deployment guide's Security Checklist lists the keyring as a production requirement.

## Decision

**The store keys its digests under `FUGUE_TOKEN_STORE_KEYS`, per tenant, and owns its digest scheme.**

- **The key ring.** `FUGUE_TOKEN_STORE_KEYS` is parsed by `parseTokenStoreKeyring` (`packages/host/src/domain/token-store-keyring.ts`): canonical base64 of exactly 32 bytes per key (the custody keyring's decoder, `packages/host/src/domain/base64-key.ts`), a kid of 1 to 32 of `A-Z a-z 0-9 _ -`, and `active` one of the kids. A malformed keyring refuses the boot (`config-invalid`). No diagnostic echoes key material.
- **The digest.** `TokenDigest` (`packages/host/src/domain/token-digest.ts`) is a union:
  - `{ scheme: "sha256", hex }`, the unkeyed digest;
  - `{ scheme: "hmac-sha256", kid, hex }`, HMAC-SHA256 under HKDF-SHA256(the kid's key, info `fugue-token-store|<tenant>`).

  Its Redis key suffix is `<hex>` or `hmac-sha256:<kid>:<hex>`. The two spellings cannot collide: an unkeyed suffix is exactly 64 hex characters. `parseDigestKeySuffix` reads a suffix back, and is the round trip of `digestKeySuffix`.
- **The posture.** `TokenDigestPosture` is `unkeyed` or `keyed` (the keyring, and whether legacy SHA-256 records are still read). `tokenDigestsOf(posture, tenant, token)` answers every digest a store reads the token under, active first.
  - Unkeyed: only the SHA-256 digest, as before.
  - Keyed: the active kid's digest, then every other kid's, then the SHA-256 digest while `FUGUE_TOKEN_STORE_LEGACY_READ` is true (the default).

  Setting it false needs a keyring (a config issue otherwise).
- **The port takes the token.** `TokenStorePort.resolve(token)` and `store(team, token, grant)` take a `TeamTokenShaped` token. The callers' hash function and its digest type are removed from the domain.
- **A bearer without the team-token shape is refused before any lookup.** Both auth paths (`packages/host/src/http/middleware/auth.ts`, `packages/host/src/http/authenticate-identity.ts`) answer 401 for a bearer that is neither the admin token, a realm JWT nor `fug_`-shaped, without reading the store. Admin creation and bootstrap only ever store `fug_`-shaped tokens, so no stored token is refused. One answer changes: such a bearer during a token-store outage was a 503 and is now a 401.
- **Dual read.** `resolve` reads every digest in parallel and takes the first hit in order. A known token and an unknown one issue the same reads, so the extra lookups add no timing signal of their own.
- **Migrate on use.** A hit on any digest but the active one is moved. `digestMigrationOf` (pure) compares the hit digest, the active digest and the digest the team record names:
  - **`move`**: the team record names the hit digest. The decision carries that record, whose exact bytes the move guards on. One `setAllIfValues` transaction guards the team record and the old token record on their exact bytes. It writes the team record naming the active digest, and the token record under the active digest. The record's `retired` list is the union (`retiredDigestsBesides`) of the list it already held and every other digest a copy could sit under on this host (`retiredDigestsOf`: each other kid's, and SHA-256 whether or not legacy read holds). The union keeps a copy under a kid since dropped from the keyring on record, so revoke still deletes it and restoring that kid's key cannot bring a revoked token back. Then every retired copy is deleted.
  - **`finish`**: the team record already names the active digest. This is a use that read the token records before a concurrent move committed and the team record after it. The decision carries the record, and the copies its `retired` list names, with the host's own retired digests, are deleted.
  - **`unowned`**: the team record names neither, or is gone. The record is left in place and a warning is logged. The token still authenticates, as any token record did before this ADR.

  Two concurrent first uses of one token both read the old record, and exactly one transaction commits; the others answer the same grant. Migration never fails a request: a failure, or a thrown error, is logged and the token still authenticates under its older digest.
- **Revocation deletes every digest a record names, then the record only if it is unchanged.** `revoke` reads the team record and deletes the token records under its digest and every `retired` digest. A copy a failed cleanup left behind is deleted with them, so it cannot authenticate after the revoke. It then deletes the team record with `compareAndDelete` on the bytes it read. If a migration committed in between, the record changed: revoke reads it again and repeats, up to three times, then fails. The other order of events is safe too: a revoke that deleted the team record first makes the migration's guard fail, and nothing is written.
- **Persistent guarded writes.** `RedisGuardedWrite.opts` gains `RedisPersistent`, `{ persist: true }`, a SET with no expiry, because token records never expire.
- **A team record never names its live digest as retired.** Every team record the store holds, whether written, moved or parsed, is built by one constructor (`teamRecordOf`, private to the adapter). It normalises the `retired` list through `retiredDigestsBesides`: no digest twice, and never the digest the record names. A `finish` over a hand-edited record therefore cannot delete the live token record.
- **The census and the boot report.** The census is its own port, `TokenDigestCensusPort` (`packages/host/src/ports.ts`), apart from `TokenStorePort`: only the boot report reads it, and only a store that digests has one. It carries the store's own `posture`, so the report describes the store it counted. `digestCensus()` reads every indexed team record and `digestCensusOf` sorts the digests they name into three groups: on the active digest, readable and awaiting migration, and unreadable (a kid no longer in the keyring, SHA-256 with legacy read off, or an HMAC record on a host with no keyring). `reportTokenStoreAtBoot` logs the posture (`tokenDigestPostureReportOf`) and the census (`digestCensusReportsOf`) when the host and the supervisor boot. The supervisor opens every store it uses, its platform store and each tenant's for bootstrap, through `openSupervisorTokenStores` (`packages/host/src/supervisor/token-stores.ts`), which reports the platform store's posture as a warning when unkeyed. An unreadable record is a warning: its token no longer authenticates. A census that cannot be read is a warning, never a boot failure.
- **No keyring, no refusal.** Unset, the store stays SHA-256 and every boot says so. This is a warning under the supervisor and its workers, and information on a single-tenant host.

## Amendment — a declarative bootstrap may name a digest (2027-01-02, #238)

**Status:** Accepted. Adds `seedDigest` to the port; adapter details are in [0149](0149-host-dx-wire-contract-ceremony-free-boot-and-widened-enums.md).

`TEAM_TOKENS_BOOTSTRAP` and `TEAM_TOKENS_BOOTSTRAP_PATH` accept a team map whose values are either a raw `fug_…` token or a digest seed `{ digest, label?, createdAt? }`. A digest seed parses through `parseDigestKeySuffix` as 64 lowercase hex characters or `hmac-sha256:<kid>:<64 lowercase hex>`, so it names a digest this store can read under its posture. `TokenStorePort.seedDigest` is optional: a store that only accepts raw tokens omits it, and boot refuses a digest seed instead of dropping it or storing it as a token. The Redis store writes the team record, the token record and the team index for the digest; a repeated digest for the same team is idempotent, a different digest for a team with an existing record revokes the old records before writing the new one, a digest already held by another team is refused, and a digest unreadable under the current posture is refused. No error or log names the digest or the raw token.

## Consequences

- A Redis reader without the keyring cannot tell which token a digest belongs to. Digests from two tenants' stores, or from the platform store and a tenant's, cannot be compared.
- Rotation is a config change: add a kid, switch `active`, restart. Records under the old kid move as their tokens are used. Drop the old kid when the boot census shows none awaiting migration, or accept that the rest stop authenticating and re-issue them. The runbook is in `packages/host/docs/deployment.md`.
- An unknown token now costs one Redis GET per readable digest instead of one: the active kid, each other kid, and SHA-256 while legacy read is on. The reads run in parallel. Switching legacy read off once the census shows no SHA-256 records drops the extra read.
- Removing a kid, or switching legacy read off, too early silently strands the records still under it. The boot census reports them as unreadable, with a warning.
- The keyring is a host secret, read by the supervisor and inherited by every worker it spawns. A worker could derive another tenant's key, but the per-tenant Redis ACL keeps it from reading that tenant's records.
- The token store needs the transaction-capable Redis port (`setAllIfValues`). Wiring checks for it (`tokenStoreRedisOf`), as HITL does.
- The digest scheme is a storage format. A known-answer vector, checked against an independent RFC 5869 implementation, pins it in `packages/host/src/__tests__/domain/token-digest.property.test.ts`: a change to the derivation would strand every record.
- The migration contract (`packages/host/src/__tests__/token-store-migration.test.ts`) runs over the in-memory Redis and, with `REDIS_URL` set, a live server, where the concurrent first use meets a real WATCH/MULTI. The scoped per-tenant ACL user runs the store's whole life in `packages/host/src/__tests__/integration/isolation-redis-acl-real-server.test.ts`. Every acceptance world digests under a keyring, and `packages/host/src/__tests__/acceptance/run-authority-admission.acceptance.test.ts` sends a keyed token and a legacy one through the real auth middleware.
- The reference multi-tenant manifest (`packages/host/deploy/multi-tenant-openshift.yaml`) reads the keyring from its secret with `optional: true`, as this decision requires: a secret without the key boots unkeyed and warns.
- `packages/host/src/__tests__/team-token-bootstrap.test.ts`: parsing raw and digest seeds, no echo of values, digest seeding and resolution, idempotence, rotation, cross-team collision, an unreadable posture, and a store without `seedDigest`.
- `packages/host/src/__tests__/host-dx-238.test.ts`: a single-tenant host seeds raw and digest maps at boot and refuses a malformed seed before binding.
