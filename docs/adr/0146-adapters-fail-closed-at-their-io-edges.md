# ADR 0146: Adapters fail closed at their I/O edges, and logs carry no untrusted payload

## Status
Accepted (2027-01-02). Closes issue #236. Amends [0034](0034-raw-git-via-bun-spawn.md), [0051](0051-extensible-capability-registry.md), [0060](0060-hitl-suspend-resume-primitive.md), [0087](0087-streaming-xlsx-reader-with-central-directory-random-access-and-exact-sheetjs-semantics.md), [0088](0088-runtime-dependencies-fflate-and-saxes-sheetjs-exceljs-and-jszip-become-dev-only.md), [0110](0110-a-browser-starts-a-delegated-run-with-the-users-entra-token-acquired-silently.md), [0112](0112-a-runs-failure-tells-its-caller-only-what-its-class-allows.md) and [0136](0136-one-gate-decides-what-text-a-trace-may-carry.md).

## Context

An audit of `main` at `8af7337b` (version 0.30.0) found that the boundaries that
promised confinement, credential safety or bounded work did not all hold:

- `FilePromptRegistry.load` read a prompt file before checking the registry and
  accepted `../` names; `@fuguejs/fs` confined paths lexically, so a symlink
  inside `rootDir` escaped it.
- `ctx.http` had no URL/IP allowlist, followed redirects and had no default
  deadline. Graph redirects were followed with `Authorization` attached; the
  path-resolving wrapper used `redirect: "follow"`, left Graph IDs
  unencoded, and ignored `@odata.nextLink`. Other credential-bearing fetches
  (`bot-token`, bot connector, Teams webhook, form-POST token transport, Graph
  transport, MS Graph token provider, `http-auth`, `delegation-client`) lacked
  redirect refusal and/or a timeout.
- The admin tenant handler (`packages/host/src/http/handlers/admin/tenants.ts`)
  and the manifest handler rendered raw internal error strings at 5xx.
  Operator logs could carry untrusted bytes: corrupted-cache previews, Git URLs
  with userinfo, Graph upstream messages, and SQL snippets in PG/Oracle errors.
- Oracle had no query deadline and closed its pool with a zero drain;
  `createCachedDocumentParser` let one caller's abort cancel the shared read
  and kept an unbounded memo; xlsx capped an entry at 512 MiB and inflated
  all of shared strings; HTTP-auth did not normalize header casing or accept a
  cancellation signal; the audit channel slept up to a second on a full pipe.

## Decision

- **Confine paths before reading, including symlinks.** `FilePromptRegistry`
  reads and validates the registry entry first, requires a single path segment
  and confirms the resolved prompt file stays under `dir`. `@fuguejs/fs`
  checks `realpath` of the opened target against `realpath(rootDir)` through
  the optional `FsLike.realpath` seam: an escaping symlink is a non-retriable
  `node-crash`, while a symlink inside the root is allowed.
- **`ctx.http` is an SSRF-guarded client with bounded requests.**
  `HttpCapabilityConfig` adds `allowedHosts` (exact or `*.suffix`) and
  `allowPrivateNetworks` (default false). URLs with credentials, non-HTTP(S)
  protocols, hosts outside the allowlist, or loopback/private/link-local/
  reserved addresses (IPv4 and IPv6) are refused before any fetch. Redirects
  are manual and every 3xx is refused; the default timeout is 30 s.
- **Graph redirects and pagination fail closed.** A 3xx is followed only for a
  `/content` URL, only to a public HTTPS target without credentials, never
  forwarding `Authorization`; chained redirects and any other redirect are
  non-retriable errors. Path-resolving Graph JSON calls send
  `redirect: "error"`, encode every Graph ID as one path segment, and follow
  `@odata.nextLink` only on the configured Graph origin and base-path prefix,
  bounded to 20 pages.
- **Every credential-bearing egress refuses redirects and has a deadline.**
  Bot token (30 s default), bot connector (configurable, 30 s default), Teams
  webhook (30 s), form-POST token transport (30 s), Graph token provider
  (15 s), Graph identity transports, `http-auth` token mint and request paths
  (30 s defaults) all send `redirect: "error"` and an `AbortSignal` bound.
  `http-auth` strips every casing of `authorization` before setting its managed
  header, accepts a per-request `AbortSignal`, and cancels already-aborted calls
  before asking for a token. `@fuguejs/delegation-client` keeps the host's
  subpath, bounds requests at 30 s by default, and refuses a reauthorization
  endpoint that does not match the requested run id before asking for a token.
- **5xx surfaces and operator logs do not echo untrusted text.** The admin
  tenant and manifest handlers call `discloseHostError` /
  `discloseFrameworkError` and log the detail only. The Graph transport logs
  method, path, status and a bounded upstream code, never the upstream message
  or body. Git URLs are stripped of userinfo in errors, operations and stderr;
  PG and Oracle errors omit SQL text; a corrupted cache entry logs `rawLength`
  and `invalid JSON` only, never a raw preview or parser message. The audit
  channel waits 1 ms × 20 attempts (about 19 ms) on `EAGAIN`, not up to 1 s.
- **Resource and client bounds are explicit.** Oracle passes `callTimeout`
  (default 30 s) to the pool and drains for 10 s on `close`. The cached
  document parser keeps an LRU bounded to `maxEntries` (default 128), isolates
  each caller's abort from the shared in-flight work, and refuses an
  already-aborted caller before touching the source. xlsx caps each inflated
  entry at 64 MiB and streams shared strings through a SAX feed instead of
  inflating the whole XML.

## Consequences

- **Positive:** tracked/content boundary bugs become typed, non-retriable
  refusals before effect; one aborting caller can no longer poison another's
  document read; long or hung downstream calls cannot pin workers or pools;
  operator logs no longer retain payloads or credentials that
  `TRACE_CONTENT=redacted` keeps out of traces.
- **Negative:** DAGs that fetch loopback or private-network hosts through
  `ctx.http` must opt in with `allowPrivateNetworks: true` or configure
  `allowedHosts`. Callers relying on redirect-following through credential-
  bearing clients must follow the documented explicit path instead. The 64 MiB
  per-entry xlsx cap rejects genuinely huge single-part workbooks (a deliberate
  zip-bomb trade-off), and a shared-strings part that fails to parse now fails
  during its streaming read with the same `node-crash` class.

## Verified by

- Prompt registry: `packages/framework/src/__tests__/prompt-registry.test.ts`
  (traversal refused before any file open, even for a registered name).
- SSRF/redirects: `packages/framework/src/__tests__/http-capability.test.ts`,
  `packages/adapter-ms-graph/src/__tests__/security-236.test.ts`,
  `packages/http-auth/src/__tests__/security-236.test.ts`, and
  `packages/delegation-client/src/__tests__/security-236.test.ts`.
- FS symlinks: `packages/adapter-fs/src/__tests__/fs-adapter.test.ts`.
- 5xx and log redaction: `packages/host/src/__tests__/security-adapters-236.test.ts`,
  `packages/host/src/adapters/__tests__/fetch-graph-http.test.ts`,
  `packages/host/src/__tests__/fetch-identity-transports.test.ts`,
  `packages/host/src/__tests__/audit-channel.test.ts`,
  `packages/adapter-pg/src/__tests__/security-236.test.ts` and
  `packages/adapter-oracle/src/__tests__/oracle-adapter.test.ts`.
- Resource bounds: `packages/document-source/src/__tests__/security-236.test.ts`,
  `packages/xlsx/src/__tests__/security-236.test.ts` and
  `packages/xlsx/src/__tests__/zip.test.ts`.
