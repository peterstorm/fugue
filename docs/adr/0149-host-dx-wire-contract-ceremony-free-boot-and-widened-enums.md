# ADR 0149: A host boots without ceremony, exports its wire contract, and survives a widened enum

## Status

Accepted (2027-01-02, issue #238). Amends [0116](0116-one-behaviour-manifest-decides-what-a-changed-dag-may-resume.md), [0113](0113-the-team-token-store-keys-its-digests-under-a-host-keyring.md) and [0143](0143-a-run-may-continue-past-a-schema-it-no-longer-reads.md).

## Context

Standing up a local host took ceremony that hid its actual contract. A developer needed a git URL even with `DAGS_LOCAL_PATH`, a real LLM key to boot, a hand-minted team token, and a guess at the JSON shapes of `POST /dags/:id/run`, `GET /runs/:runId`, `GET /reviews` and the decision and cancel endpoints. Writing a client meant reading the handlers. The package also published a `host` bin that collides with `host(1)`, and Bun silently loaded `.env` files from the caller's directory into a process that is supposed to receive its environment from its launcher. Finally, adding one enum value to a node's output schema refused every parked run, because the manifest treated any schema change as a contract change, even when the new literal set was a superset of the old.

## Decision

### One exported wire contract

- `@fuguejs/host/wire` exports the Zod schemas for the host's run, review, decision and cancel envelopes, its errors, its status union, its path builders, and a thin `createHostWireClient` over an injected `fetch`.
- The schemas are the single description of what the host answers; the client parses every reply with them and never casts. Requests are schema-valid JSON objects, with `actedBy` attribution beside the authenticated principal and no authority in it.
- A client call returns a `Result` with one of three typed failures: an HTTP error carrying the host's code and message, an unreachable transport, or a response the schemas refuse. A `POST /dags/:id/run` answer is the queued 202 form or the synchronous 200 form, never an unparsed mix.
- The host binary is `fugue-host`; `host` is no longer a published bin because it collides with the system resolver's `host(1)`.

### A host that boots with what it actually needs

- `DAGS_REPO_URL` is optional when `DAGS_LOCAL_PATH` is present. One of the two is required; a whitespace-only URL does not satisfy it.
- `LLM_PROVIDER` gains `none` and `stub`, both needing no provider key or endpoint.
  - `none` refuses every LLM call with a non-retriable `node-crash` naming the setting, so a DAG without LLMs still runs and one that calls a model says exactly what is missing.
  - `stub` synthesizes a deterministic minimal value that satisfies the node's Zod schema (constants, first enum option, first union branch, required object fields, arrays, bounded strings) with zero token usage, and returns a `node-crash` when no value satisfies the schema. It is for local harnesses and tests, never production.
- `fugue check [dir]` aggregates the existing single-DAG lint over every `dag.ts` under a directory, skipping `node_modules` and version-control directories, and answers one JSON report. `fugue lint` remains the single-file command.

### A caller's `.env` never joins the host's environment

- Bun auto-loads `.env*` files from the working directory unless `--no-env-file` or an explicit `--env-file` is passed. Every host entrypoint refuses to boot when such a file sits in the working directory and neither flag was given, naming the directory and the two ways out.
- Each binary carries `#!/usr/bin/env -S bun --no-env-file` (or is spawned with the flag): the supervisor, every worker, thin init, the single-tenant host, and the onboarding command. The launcher owns the environment; a stray local file cannot add an admin token, rotate the token keyring, or point the host at another Redis.

### Declarative team-token seeds

`TEAM_TOKENS_BOOTSTRAP` (inline JSON) and `TEAM_TOKENS_BOOTSTRAP_PATH` (file; file wins) accept a map of team name to either a raw `fug_…` token or a digest seed `{ digest, label?, createdAt? }`. This is the same bootstrap parsed by the supervisor and by a single-tenant host.

- A digest seed is `64` lowercase hex characters or `hmac-sha256:<kid>:<64 lowercase hex>`, parsed as a branded `TokenDigest` through the existing digest-key parser.
- Seeding by digest requires `TokenStorePort.seedDigest`. A store that only knows how to digest raw tokens omits it; boot then refuses a digest seed rather than silently dropping it or storing the digest as a token.
- The seeding step is shared by both boot paths and is idempotent. A raw token already belonging to the same team is a no-op; a token owned by another team is refused. A changed digest for a team revokes the old digest records and writes the new one. A digest already held by another team is refused. A digest unreadable under the store's posture is refused.
- A worker never seeds from its own environment: its supervisor has already written the records, and `TEAM_TOKENS_BOOTSTRAP` / `TEAM_TOKENS_BOOTSTRAP_PATH` are dropped from the worker's environment like the other bootstrap-only secrets.
- Errors and logs never echo a raw token or digest; a malformed digest or an owning-team collision names the team, not the value. The parser lives in `packages/host/src/domain/team-token-seed.ts`; the seeding lives in `packages/host/src/adapters/team-token-bootstrap.ts`; the bootstrap text resolution lives in `packages/host/src/adapters/bootstrap-text.ts`.

### An enum-only schema widening is recorded, not refused

- A leaf manifest now stores `widenable: { input, output }`, trees derived from the Zod schemas: a `z.enum` becomes its sorted literal set; other constructs keep their structural identity, and anything that cannot be encoded yields `null`. The field is absent in manifests written before this change, so an older manifest proves nothing and keeps refusing.
- On resume, a changed `input` or `output` schema is compared from those trees. When both trees exist and every difference is an enum whose option set grew (at the top level or nested inside an object, array or other container), with all other structure and constraints identical, the change is recorded with `widening: "enum"` instead of refused. Narrowing an enum, adding a field, changing a type or changing any other constraint is still refused as before.
- A widened schema does not mark stored outputs outdated in `outdatedOutputsAfter` (see the amendment to [0143](0143-a-run-may-continue-past-a-schema-it-no-longer-reads.md)). A reroute that reads an old output after an enum widening is allowed, because the old literal is still valid in the new enum.
- The proof walks the whole schema tree: every leaf, field and constraint must match except that an enum's option set may only grow. Any unencodable or cyclic part yields no proof, so the change keeps refusing.

## Consequences

- A local host starts with `DAGS_LOCAL_PATH`, `REDIS_URL`, `ADMIN_TOKEN`, and `LLM_PROVIDER=none` or `stub`; no git URL, no model key, and no hand-minted token are needed when the bootstrap map is given.
- A compiled `@fuguejs/host` client no longer hand-parses responses; a host wire change breaks the schemas in one place. The client does not retry, batch or hide HTTP status codes; those remain the caller's policy.
- Every existing deployment that relied on Bun auto-loading a `.env` from its working directory must pass `--env-file` or the file explicitly; the refusal names the directory and the two flags. The `--no-env-file` shebang applies when the entrypoint is executed directly; a launcher that prepends `bun` must pass the flag itself.
- Declarative digest seeding lets a deployment restore team tokens from a secret store without ever putting raw tokens in configuration; the digest is useless without the matching store keyring, and an unkeyed store refuses a HMAC digest it cannot read.
- An enum widening keeps a parked run alive across a deploy that only adds a new literal value. A narrowing or structural change still refuses; a run parked before the widening was written has no `widenable` trees and still refuses until it is restarted.
- The manifest gains an optional field, and old manifests remain readable; the resume contract hash is unchanged.

## Considered and rejected

- **Expose only TypeScript types and a hand-written client.** Types describe nothing at runtime; a schema the host also exports is what lets a client reject a malformed reply and keeps the shapes aligned with the handlers.
- **Keep `LLM_PROVIDER=anthropic` with a dummy key for local boot.** A fake key passes configuration and fails later at the first model call, far from the cause. `none` fails at the call with the setting named; `stub` lets a DAG that needs a model complete deterministically.
- **Make `DAGS_REPO_URL` default to an example URL.** A default that points at a missing repository fails at clone time; requiring one of the local path or the URL refuses at boot with the field named.
- **Read `.env` and ignore it.** Silent ignoring makes a developer believe their file took effect. Refusing says what happened and how to opt in.
- **Seed a digest into an arbitrary store by writing a token record directly.** The store owns its digest scheme and posture; a digest it cannot read would be a record that never authenticates. An optional `seedDigest` keeps the refusal explicit.
- **Mark every schema widening additive, or compare stored values against the new schema.** A superset of literal values is safe for a stored output; a new field or widened number can still mean something different. The narrow enum-superset rule is the one the manifest can prove from the schema alone.

## Verified by

- `packages/host/src/__tests__/wire.test.ts`: every status variant, path encoding, queued and synchronous starts, review list and decision, host error codes, malformed replies, unreachable hosts, and envelope alignment with the handlers.
- `packages/host/src/__tests__/host-dx-238.test.ts`: zero-ceremony config, `none` and `stub` clients, the env-file guard, and raw and digest token seeding booting the single-tenant host.
- `packages/host/src/__tests__/team-token-bootstrap.test.ts`: raw and digest parsing, no echo of values, digest seeding, idempotence, rotation, cross-team collision, unreadable posture, and a store without `seedDigest`.
- `packages/framework/src/__tests__/cli/check.test.ts`: aggregating clean and broken DAGs, skipping `node_modules`, and the bin's exit code and JSON report.
- `packages/framework/src/__tests__/behaviour-manifest.test.ts` and `packages/framework/src/__tests__/settled-nodes.test.ts`: enum widening recorded, narrowing and new fields refused, nested enum widening accepted, older manifests proving nothing, and stored outputs not marked outdated by a widened enum.
