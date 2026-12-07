# #92: HMAC-keyed team-token store — review dispositions

Decision record: `docs/adr/0113-the-team-token-store-keys-its-digests-under-a-host-keyring.md`.

## Round 1 (runs `hmac92-r1A` production + new tests, `hmac92-r1B` docs + mechanical test updates)

The diff was over the reviewers' read budget, so the scope was split into two explicit-file runs. 13 reviewers, no criticals.

| Finding | Reviewer(s) | Disposition |
|---|---|---|
| `commitMove` rewrites `retired` from the current posture only, dropping a copy under a kid since removed; a later key restore resurrects a revoked token | code-reviewer, silent-failure-hunter, code-simplifier (A) | **Fixed.** `retiredDigestsBesides(active, recorded, posture)` (pure, property-tested) unions the record's list with the posture's; `finish` now carries the record and deletes its list too. Two contract rows (in-memory + live Redis), each killing its mutant. |
| `parseStoredTeamRecord` accepts `retired` naming the live digest or duplicates | type-design-analyzer (A) | **Fixed.** Parsing normalises through `retiredDigestsBesides`. |
| `tokenDigestsOf` uses `keys.get(kid)!` | type-design-analyzer (A) | **Fixed.** The keyring carries `activeKey` (a copying getter); the others come from the map's entries. No assertion left. |
| Config pair `(KEYS unset, LEGACY_READ=false)` representable outside the schema | type-design-analyzer (A) | **Dismissed.** `TokenDigestPosture` itself cannot represent it (`unkeyed` has no `legacyRead`); the raw env pair is only reachable through `HostConfigSchema`, whose refinement refuses it. A derived non-env field on the env-shaped `HostConfig` would be a second source of truth. |
| `digestCensus` widens `TokenStorePort` for every auth fake | architecture-tech-lead (A, B) | **Fixed.** `TokenDigestCensusPort { posture, digestCensus }`, implemented by the Redis store only; fakes and the in-memory store dropped their census. |
| Boot report built a second store and re-derived the posture | architecture-tech-lead (A) | **Fixed.** The census port carries the store's own posture, and `reportTokenStoreAtBoot(store, logger, level)` reads it; host.ts builds the routed store through one `routedTokenStore`, main-supervisor through one `configuredTokenStore`. |
| Host/worker unkeyed log level untested | pr-test-analyzer (A) | **Fixed.** `host-uds-bind.test.ts`: UDS worker unkeyed → warn; TCP host unkeyed → info, no warn; keyed worker → active kid + census, no warn. |
| `moveToActive` corrupt / absent team record arms untested | pr-test-analyzer (A) | **Fixed.** Parameterised edge row: grant returned, keyspace unchanged, warning logged. |
| Acceptance worlds unkeyed; no keyed bearer through the real middleware | pr-test-analyzer (B, twice) | **Fixed.** `ACCEPTANCE_TOKEN_POSTURE` (keyed) in every world; two admission rows: keyed token stored HMAC-only and served 200; a legacy SHA-256 token served 200 and moved. |
| Manifest `secretKeyRef` required contradicts ADR's no-refusal decision | code-reviewer, architecture-tech-lead (B) | **Fixed.** `optional: true`; manifest comment, multi-tenant guide and ADR consequence say so. |
| `ALL_ACL_ROWS_SKIPPED = "11 skip"` hand-synced | comment-analyzer, architecture-tech-lead (B) | **Fixed.** A count-free pattern (`0 pass, N>0 skip, 0 fail`). |
| `booleanEnvFlag(unset)` misnamed | code-simplifier (A) | **Fixed.** `whenUnset`. |
| Shape-refusal rationale duplicated in both auth paths | code-simplifier (A) | **Fixed.** Both point at ADR-0113; one keeps the one-line reason. |
| `failing` / `throwing` / `neverSettles` / counting Proxies; duplicate `keyringOf` | code-simplifier (A) | **Fixed.** One `overriding` helper; `testKeyring` fixture shared by both test files. |
| `none` arm unreachable from production (resolve pre-filters) | code-simplifier (A) | **Dismissed.** The pure decision stays total; the pre-filter spares the active path a team-record read. Documented on the type. |
| `retiredDigestsOf` recomputes HKDF/HMAC already done in resolve | code-simplifier (A) | **Dismissed.** Once per migrated record; keeping `retiredDigestsOf`'s contract independent of the read order is worth more. |
| Stale `fug_acme` comments; "Team→hash reverse index" row; onboarding fake comment | comment-analyzer (B) | **Fixed.** Comments reworded; auth.md row says digest and retired; the onboarding e2e now uses `createInMemoryTokenStore`. |
| Third hand-written token store in onboarding e2e | architecture-tech-lead (B) | **Fixed.** Replaced by the adapter. |
| Bound `token` vs repeated `teamToken("acme")`; `acmeToken` unused in requests; three shape guards; async `authDeps` | code-simplifier (B) | **Fixed.** Bound values used; `asTeamToken` fixture; `authDeps` synchronous over `resolvingTokenStore`. |

## Round 2 (runs `hmac92-r2A`, `hmac92-r2B`)

5 of 13 reviewers clean; the rest advisory, no criticals.

| Finding | Reviewer(s) | Disposition |
|---|---|---|
| Supervisor's posture wiring (platform store, bootstrap tenant stores, warn level) untested | pr-test-analyzer (A) | **Fixed.** Extracted `openSupervisorTokenStores` (`supervisor/token-stores.ts`); `main-supervisor.ts` opens every store through it. `supervisor/token-stores.test.ts`: keyed stores write HMAC, per tenant; unkeyed warns. |
| Bootstrap reconcile not exercised against digesting stores | pr-test-analyzer (A) | **Fixed.** Same file: a legacy re-seed migrates to one HMAC record in both stores; a rotation leaves one record and the old token resolves to nothing. |
| Persisted `retired` parse paths untested | pr-test-analyzer (A) | **Fixed.** Two corrupt-record rows (not a list, not a digest) and a row where `retired` names the live digest twice: listing reads it, revoke deletes every copy. |
| `StoredTeamRecord` invariant only in the parser | type-design-analyzer (A) | **Fixed.** Branded; `teamRecordOf` is its only builder (store, move, parse). |
| `tokenDigestPostureOf` accepts the illegal env pair | type-design-analyzer (A) | **Dismissed** (as round 1): the posture type cannot represent it, and the schema refuses the pair. |
| Unreadable record is a plain 401 with no per-request signal | silent-failure-hunter (A) | **Dismissed.** A missed lookup names no team, and the key that would find the record is the one removed; the boot census warns with the consequence and the remedy, and the runbook says when to drop a kid. |
| Migration guard/write set and revoke pass built inline in the shell | architecture-tech-lead (A) | **Dismissed.** The guard/write pairing is the adapter's key layout; the decisions (`digestMigrationOf`, `retiredDigestsBesides`) are pure and property-tested, and the contract runs the real interleavings over a live Redis. |
| Census port carries `posture` as data; level policy at two call sites | architecture-tech-lead (A) | **Dismissed.** Carrying the store's own posture is what round 1 asked for (the report describes the store counted); the level is a fact of each deployment shape, one per entry point, both tested. |
| `copyKey` duplicated in both keyrings | code-simplifier (A) | **Fixed.** `copyKeyBytes` in `base64-key.ts`. |
| 34 × `createRedisTokenStore(tokenStoreRedisOf(…), TENANT, UNKEYED_POSTURE, …)` | code-simplifier (A) | **Fixed.** `storeOf` helper. |
| `found` array of which only the first is read | code-simplifier (A) | **Fixed.** `hit ??=`, every read still checked. |
| Empty `none` arm | code-simplifier (A) | **Fixed.** One-line note that resolve never reaches it. |
| `keyringOf` alias | code-simplifier (A) | **Fixed.** Uses `testKeyring`. |
| Runbook says both env vars are set; manifest wires only the keyring | comment-analyzer (B) | **Fixed.** deployment.md says the manifest wires the keyring only and how to add legacy read. |
| Onboarding e2e asserts the adapter's `_grants` | architecture-tech-lead (B) | **Fixed.** Asserts through `listTeams`. |
| Keyed acceptance posture lives in a world module | architecture-tech-lead (B) | **Fixed.** `KEYED_TOKEN_POSTURE` in `fixtures/team-token.ts`. |
| Repeated acme auth literal; inline two-tenant store; repeated `asTeamToken` | code-simplifier (B) | **Fixed.** `acmeAuth`, `tenantTokenStore` in setup, narrowed once. |
