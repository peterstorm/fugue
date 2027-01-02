# Fugue

DAG-shaped, durable runtime for LLM-bearing workflows. Typed orchestration of multi-step AI pipelines with crash-resume, human-in-the-loop gates, identity-scoped capabilities, freshness-aware state management, and production observability.

## Packages

The eleven public packages version in lockstep (currently **0.30.0**) and publish under the `@fuguejs/*` scope. The repository also contains five private example workspaces (`packages/examples` and the four under `examples/`); root verification delegates to every workspace's scripts.

| Package | Name | Description |
|---------|------|-------------|
| [`packages/framework`](packages/framework/) | `@fuguejs/framework` | Core DAG runtime — node types, state-machine executor, source nodes, capabilities, `Result` types, branded IDs, and the `fugue` CLI |
| [`packages/host`](packages/host/) | `@fuguejs/host` | Production HTTP host — git sync, auth, concurrency, circuit breakers, durable HITL approvals, identity-scoped capability brokering |
| [`packages/document-source`](packages/document-source/) | `@fuguejs/document-source` | `DocumentSource` capability — typed file refs, caching parser, adapter contract |
| [`packages/adapter-fs`](packages/adapter-fs/) | `@fuguejs/fs` | Filesystem `DocumentSource` adapter (root-confined) |
| [`packages/adapter-ms-graph`](packages/adapter-ms-graph/) | `@fuguejs/ms-graph` | Microsoft Graph / OneDrive / SharePoint `DocumentSource` adapter |
| [`packages/adapter-pg`](packages/adapter-pg/) | `@fuguejs/pg` | PostgreSQL capability adapter |
| [`packages/adapter-oracle`](packages/adapter-oracle/) | `@fuguejs/oracle` | Oracle thin-mode capability adapter |
| [`packages/delegation-client`](packages/delegation-client/) | `@fuguejs/delegation-client` | Browser client for delegated runs: reads what the host requires and presents the user's Entra token per agent, silently through MSAL under a realm that brokers Entra (ADR-0110) |
| [`packages/http-auth`](packages/http-auth/) | `@fuguejs/http-auth` | OAuth client-credentials HTTP capability with token reuse and credential-safe errors |
| [`packages/teams-bot`](packages/teams-bot/) | `@fuguejs/teams-bot` | Teams bot primitives: Bot Framework token verification, credentials, proactive connector and message edits |
| [`packages/xlsx`](packages/xlsx/) | `@fuguejs/xlsx` | Workbook parsing (`.xlsx` → typed rows) |
| [`packages/examples`](packages/examples/) | `@fuguejs/examples` | Thirteen golden, lint-clean example DAGs (`01`–`13`) |
| [`examples/hitl-smoke`](examples/hitl-smoke/) | `@fuguejs/hitl-smoke` | End-to-end human-in-the-loop suspend/approve/resume smoke test |
| [`examples/observability-smoke`](examples/observability-smoke/) | `@fuguejs/observability-smoke` | End-to-end check that a host run's traces, events and metrics reach MLflow and Azure AI Foundry |
| [`examples/delegated-frontend`](examples/delegated-frontend/) | `@fuguejs/delegated-frontend` | Reference browser app for delegated runs (keycloak-js, MSAL, the delegation client) with its live Playwright check |
| [`examples/live-e2e`](examples/live-e2e/) | `@fuguejs/live-e2e` | Live provisioning and verification kit for the Teams bot and Entra runbooks |

## Quick Start

Repository contributors use the fail-closed root gate:

```bash
# Bun must exactly match packages/host/Dockerfile (currently 1.5.0).
# REDIS_URL must target an authorized, disposable, ACL-capable test server;
# the canonical CONTRIBUTING setup proves password auth. redis-server must be in PATH.
bun install --frozen-lockfile
bun run verify
```

This delegates to every workspace's `typecheck` and `test` scripts, including the framework's separate published-CLI compiler tier, and also checks the root verification scripts and shipped-doc links. See [CONTRIBUTING.md](CONTRIBUTING.md) for safe Redis setup, focused commands, exact-image Oracle proof, and release dry runs.

### Scaffold a DAG with the CLI

The framework ships a `fugue` CLI. Run it via `bunx` from a package that depends on `@fuguejs/framework`:

```bash
bunx fugue new my-team/my-dag --shape linear --llm   # scaffold a lint-clean DAG
bunx fugue lint dags/my-team/my-dag                   # validate shape + wiring
bunx fugue describe dags/my-team/my-dag               # report required capabilities
bunx fugue capabilities                               # list built-in capabilities
bunx fugue diff deployed.json dags/my-team/my-dag/dag.ts   # what a deploy does to parked runs
```

See **[Writing LLM DAGs](packages/framework/docs/llm-dag-authoring.md)** for the full authoring guide.

### Run the host locally with an example DAG

```bash
bun run hitl:smoke
```

This starts (or reuses) a loopback Redis, boots the host with [`examples/hitl-smoke`](examples/hitl-smoke/) as its local DAG repository, and drives one run through suspend, approval and resume. It needs no LLM or Azure credentials. To boot the host against your own DAG repository instead, set `DAGS_LOCAL_PATH` to it; [`examples/hitl-smoke/run.sh`](examples/hitl-smoke/run.sh) shows the full environment the host needs.

A production container image is at [`packages/host/Dockerfile`](packages/host/Dockerfile) — see the [Deployment Guide](packages/host/docs/deployment.md).

## Documentation

**Authoring**
- **[Writing LLM DAGs](packages/framework/docs/llm-dag-authoring.md)** — the canonical authoring guide (nodes, edges, `$input` wiring, capabilities, HITL gates, the CLI)
- **[DAG Type System](packages/framework/docs/dag-type-system.md)** — how `defineDag` makes illegal graphs unrepresentable
- **[Adapter Authoring](packages/framework/docs/adapter-authoring.md)** — add a new capability + adapter
- **[Writing DAGs for the Host](packages/host/docs/writing-dags.md)** — the `DagRegistration` + `fugue.yaml` deploy contract

**Operating the host**
- **[Host README](packages/host/README.md)** — architecture, configuration, HTTP API reference
- **[Deployment Guide](packages/host/docs/deployment.md)** — one-host-per-team container + Redis + OpenShift deployment
- **[Multi-Tenant Deployment](packages/host/docs/multi-tenant-deployment.md)** — one pod, many teams: supervisor + process-per-tenant workers, per-tenant DAG/secret isolation
- **[Authentication](packages/host/docs/auth.md)** — admin / team-token / OIDC auth and team isolation
- **[Human-in-the-Loop in Teams](packages/host/docs/hitl-teams.md)** — approval transports (webhook + Bot Framework)
- **[Human Review in Telegram](packages/host/docs/hitl-telegram.md)** — approve and reject in a Telegram chat, without a public address
- **[Human Review in Your Own App](packages/host/docs/hitl-own-app.md)** — your app asks for the open reviews and sends the decisions

**Reference**
- **[Team Security & Capabilities](docs/team-security-and-capabilities.md)** — single source of truth for team/tenant isolation, inbound host/DAG auth, and per-agent Entra capability minting (the system as implemented, its four-axis status matrix, and the replaced 2026-06 design as history)
- **[ADR Index](docs/adr/README.md)** — the numbered Architecture Decision Records
- **[Features](docs/features.md)** — the feature surface, end to end
- **[Observability Backends](docs/observability-backends.md)** / **[Tracing Pipeline](docs/tracing-pipeline.md)** — sending a host's traces, events and metrics to MLflow, Azure AI Foundry, or both
- **[Requirements](docs/requirements.md)** — requirement traceability (FR/NFR/SC)
- **[Contributing](CONTRIBUTING.md)** — exact-runtime verification, disposable Redis setup, CI/image parity, and release procedure

## Architecture

```
┌─────────────────┐     ┌──────────────────────┐     ┌─────────────────────┐
│   DAGs Repo     │     │     Fugue Host       │     │      Clients        │
│   (git)         │────▶│     (Bun + Hono)     │◀────│      (HTTP)         │
│                 │     │                      │     │                     │
│ dags/           │     │ • Sync loop          │     │ POST /dags/:id/run  │
│   team/dag/     │     │ • Auth (token + JWT) │     │ GET  /dags          │
│     dag.ts      │     │ • Concurrency        │     │ GET  /runs/:id      │
│     prompts/    │     │ • Circuit breakers   │     │ POST /runs/:id/     │
│     fugue.yaml  │     │ • Capability broker  │     │        approve      │
└─────────────────┘     │ • Durable HITL queue │     │ GET  /health        │
                        │ • Graceful stop      │     └─────────────────────┘
                        └──────────┬───────────┘
                                   │
                          ┌────────┴────────┐
                          │     Redis       │
                          │ • Tokens        │
                          │ • Cache         │
                          │ • Checkpoints   │
                          │ • HITL run store│
                          └─────────────────┘
```

A DAG can suspend at a **human-review gate**, persist its state to Redis, and resume when an approver responds over HTTP or in Microsoft Teams. Nodes reach the outside world only through **capabilities** (LLM, cache, prompts, HTTP, clock, documents, …); on a brokered host (`REALM_JWT_ISSUER` set) the host acquires each Microsoft 365 capability (Graph, Dataverse) per node under the agent's own Entra identity, federated from the agent's realm `client_credentials` assertion, and, for a `delegated` capability, on behalf of the run's initiator. The node receives an operation-narrowed handle, never the token. The realm never exchanges a user token (ADR 0094, ADR 0097).

## Key Design Principles

- **Functional Core / Imperative Shell** — domain logic is pure; I/O lives in adapters
- **Parse, don't validate** — raw strings cross the boundary once and become branded (`DagId`, `RunId`, `NodeId`, `GitSha`, `NonEmptyString`); illegal states are unrepresentable
- **`Result<T, E>`** — no exceptions cross module boundaries; all errors are typed
- **Exhaustive matching** — `ts-pattern` + `.exhaustive()` ensures every state is handled
- **Capabilities, not ambient I/O** — a node declares `requires`, and only the declared capabilities appear (typed and non-null) on its context
- **Explicit input wiring** — no node implicitly receives the DAG input; the request flows only along explicit `$input` (`DAG_INPUT`) edges
- **Error isolation** — one broken DAG doesn't affect others (NFR-010)
- **Immutable registries** — each sync produces a fresh frozen snapshot

## Development

```bash
bun install --frozen-lockfile  # Install the locked workspace graph
bun run verify                 # Canonical contributor gate (exact Bun + disposable Redis required)
bun run infra:up               # Optional development infrastructure: Redis + MLflow (requires podman)
bun run hitl:smoke             # Focused end-to-end HITL smoke; not a substitute for verify
bun run generate:brand-rules   # Regenerate the contract-brand lint rules from scripts/contract-brand-families.ts
```

`bun run verify` does not start or stop a contributor's Redis server, and it does not include the independent production-base-image Oracle smoke. The prerequisites and both proof surfaces are documented in [CONTRIBUTING.md](CONTRIBUTING.md).

## License

Apache License 2.0. See [LICENSE](LICENSE).
