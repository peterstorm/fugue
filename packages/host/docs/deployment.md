# Fugue Host — Deployment Guide (OpenShift)

Deploy a Fugue Host instance for a team on OpenShift with their own LLM credentials, Redis, and DAG repository.

> **This guide covers the one-host-per-team topology** (one pod per team, the
> single-tenant `main.ts` entrypoint). To run **one pod serving many teams** with
> process-per-tenant isolation, see the
> [Multi-Tenant Single-Host Deployment guide](./multi-tenant-deployment.md). Both
> topologies are supported — see its *Choosing a topology* table to decide.

---

## Table of Contents

1. [Prerequisites](#prerequisites)
2. [Build the Container Image](#build-the-container-image)
3. [Create the OpenShift Project](#create-the-openshift-project)
4. [Deploy Redis](#deploy-redis)
5. [Create Secrets](#create-secrets)
6. [Deploy the Host](#deploy-the-host)
7. [Expose via Route](#expose-via-route)
8. [Verify the Deployment](#verify-the-deployment)
9. [Provision the Team Token](#provision-the-team-token)
10. [Add a DAG](#add-a-dag)
11. [Execute a DAG](#execute-a-dag)
12. [Multiple Teams](#multiple-teams)
13. [Monitoring & Troubleshooting](#monitoring--troubleshooting)
14. [Map Fan Concurrency](#map-fan-concurrency)
15. [Scaling](#scaling)
16. [Upgrading](#upgrading)
17. [HTTP Response Hardening](#http-response-hardening)
18. [Token-Store Keyring](#token-store-keyring)
19. [Security Checklist](#security-checklist)

---

## Prerequisites

- OpenShift CLI (`oc`) with project-admin privileges
- Container registry access
- Team's DAGs git repository (HTTPS or SSH)
- Team's LLM API credentials (OpenAI, Anthropic, or Azure)
- `openssl` for generating secrets

---

## Build the Container Image

One image serves all team instances — only config differs.

```bash
# From the monorepo root
podman build -f packages/host/Dockerfile -t fugue-host:latest .

# Tag and push
podman tag fugue-host:latest your-registry.example.com/fugue/host:0.2.0
podman push your-registry.example.com/fugue/host:0.2.0
```

**What's in the image:**
- Bun 1.2 runtime (Alpine-based, ~50MB)
- `git` + `openssh-client` (for DAG repo sync over https/ssh)
- `packages/framework/`, `packages/host/`, `packages/adapter-fs/`, `packages/adapter-ms-graph/`,
  `packages/adapter-oracle/`, `packages/adapter-pg/`, `packages/http-auth/`, `packages/teams-bot/` and `packages/document-source/` source.
  `adapter-fs`, `adapter-ms-graph` and `document-source` back `DOCUMENTS_ADAPTER=fs` / `ms-graph` and are
  imported when configured. `adapter-oracle`, `adapter-pg` and `http-auth` back the `oracle`, `db` and
  `authedHttp` capabilities; the host always imports them
- Dependencies via `bun install --frozen-lockfile --production`
- Non-root user `fugue`, port 3000, health check at `GET /health`

---

## Create the OpenShift Project

One project per team's host instance:

```bash
oc new-project fugue-cx --display-name="Fugue Host — CX Team"
```

---

## Deploy Redis

Every key is tenant-prefixed, but this guide's standalone `main.ts` topology uses
the fixed tenant id `default`. Two standalone hosts pointed at one Redis would
therefore share `fugue:default:*` and are **not isolated**. Deploy one Redis per
standalone host. The multi-tenant supervisor topology may share Redis because it
routes each worker with its real tenant id and tenant-scoped ACL.

### Deploy Redis for this host (recommended)

```bash
helm install platform-redis bitnami/redis \
  --set auth.password=<generated-password> \
  --set master.persistence.size=5Gi \
  --set replica.replicaCount=2  # HA setup
```

Note the connection URL: `redis://:password@platform-redis-master:6379`

Use this URL only for this standalone host instance. Use a separate Redis URL
for another standalone team host.

### Spend-ledger backend

Stock host wiring is Redis-first and unchanged. Redis spend records survive
process replacement. They have no expiry when checkpoints have no expiry;
otherwise their TTL is at least the checkpoint TTL and, for resumable HITL
slices, at least `HITL_RUN_TTL_SEC` plus a day. If the configured Redis adapter
cannot provide the increment/read/expiry primitives, the host logs an error and
falls back to the process-local ledger; budgets then survive parks in that
process but not restarts.

Embedders using the F6 file runtime may instead construct
`createFileSpendLedger(root)` and inject it as `SharedInfra.spendLedger`. Its
backend metadata marks it authoritative and restart-durable, so Redis capability
detection does not displace it and no in-process “NOT durable” warning is emitted.
The root must be a persistent, non-symlink directory owned by the runtime user. Keep
it for at least as long as resumable run state; deleting a run's durable state
must delete its spend record in the same lifecycle operation. The backend uses
per-run lock directories and atomic rename, and is intended for F6's local
single-writer filesystem contract—not network filesystems with incompatible
rename/lock semantics. No automatic TTL, GC, or backend selection from
`DAGS_LOCAL_PATH` is provided.

### Key namespacing

The tenant is always the first namespace segment:

```
Standalone host (`main.ts`)                 Routed multi-tenant worker (`acme`)
        │                                              │
        ├─ fugue:default:tokens:<digest>               ├─ fugue:acme:tokens:<digest>
        ├─ fugue:default:teams:<team>                  ├─ fugue:acme:teams:<team>
        ├─ fugue:default:teams-index                   ├─ fugue:acme:teams-index
        ├─ fugue:default:<dagId>:cache:<key>           ├─ fugue:acme:<dagId>:cache:<key>
        ├─ fugue:default:<dagId>:<runId>:$meta         ├─ fugue:acme:<dagId>:<runId>:$meta
        ├─ fugue:default:<dagId>:<runId>:$nodes        ├─ fugue:acme:<dagId>:<runId>:$nodes
        └─ fugue:default:<dagId>:<runId>:$spend        └─ fugue:acme:<dagId>:<runId>:$spend
```

All host data keys therefore begin `fugue:<tenant>:`. Redis ACL patterns for a
routed worker must grant only `~fugue:<tenant>:*`; never derive an ACL from the
obsolete unscoped `fugue:<dagId>:*`, `fugue:tokens:*`, or `fugue:teams:*`
patterns.

### Sizing the shared Redis

| Metric | Estimate |
|--------|----------|
| Team tokens (per team) | ~1KB (hash + metadata) |
| Cache entries | Depends on DAG cache usage; TTL auto-cleanup |
| Checkpoints | Depends on DAG complexity; TTL auto-cleanup |
| **Total** (3 teams, light usage) | ~500MB—1GB |

Monitor Redis memory with `redis-cli INFO memory` and alert before capacity is exhausted. Accounting Redis must use `noeviction`: an LRU policy can evict a live `$spend` hash independently of its checkpoint, and an absent hash is the valid zero-spend representation for a new run. Eviction would therefore refill a resumed run's budget. Size persistent storage and `maxmemory` with headroom instead of relying on key eviction:

```bash
helm install platform-redis bitnami/redis \
  --set master.persistence.size=5Gi \
  --set redis.masterConfiguration.maxmemory=4gb \
  --set redis.masterConfiguration.maxmemoryPolicy=noeviction
```

> **Standalone topology:** separate Redis per host is required for isolation.
> **Multi-tenant supervisor topology:** one shared Redis is supported because
> tenant-prefixed keys and per-tenant ACL users are wired by the supervisor.

---

## Create Secrets

### Generate the admin token

```bash
ADMIN_TOKEN=$(openssl rand -base64 32)
echo "Save this: $ADMIN_TOKEN"
```

### Create the secret (example: team on OpenAI)

```bash
oc create secret generic fugue-host-secrets \
  --from-literal=ADMIN_TOKEN="$ADMIN_TOKEN" \
  --from-literal=REDIS_URL="redis://:password@fugue-redis-master:6379" \
  --from-literal=OPENAI_API_KEY="sk-proj-team-cx-key..."
```

**For Anthropic:**
```bash
oc create secret generic fugue-host-secrets \
  --from-literal=ADMIN_TOKEN="$ADMIN_TOKEN" \
  --from-literal=REDIS_URL="redis://:password@fugue-redis-master:6379" \
  --from-literal=ANTHROPIC_API_KEY="sk-ant-team-key..."
```

**For Azure:**
```bash
oc create secret generic fugue-host-secrets \
  --from-literal=ADMIN_TOKEN="$ADMIN_TOKEN" \
  --from-literal=REDIS_URL="redis://:password@fugue-redis-master:6379" \
  --from-literal=AZURE_OPENAI_API_KEY="team-azure-key" \
  --from-literal=AZURE_OPENAI_ENDPOINT="https://team-resource.openai.azure.com" \
  --from-literal=AZURE_OPENAI_DEPLOYMENT="team-chat-production" \
  --from-literal=AZURE_OPENAI_MODEL="gpt-4o-mini"
```

### Generate the token-store keyring

The team-token store keys each token's digest under `FUGUE_TOKEN_STORE_KEYS`
(ADR 0113). A production host should have one; without it the store keeps
unkeyed SHA-256 digests and every boot says so.

```bash
KID="$(date +%Y-%m)"
TOKEN_STORE_KEYS="{\"active\":\"$KID\",\"keys\":{\"$KID\":\"$(openssl rand -base64 32)\"}}"
oc set data secret/fugue-host-secrets FUGUE_TOKEN_STORE_KEYS="$TOKEN_STORE_KEYS"
```

A kid is 1 to 32 of `A-Z a-z 0-9 _ -`; each key is base64 of exactly 32 bytes.
A malformed keyring refuses the boot, naming the kid but never a key. Keep a
copy of the keyring wherever the platform keeps secrets: a lost key strands
every record under it. See [Token-Store Keyring](#token-store-keyring) for
enabling it on a host that already has tokens, and for rotation.

### (Optional) Git credentials for private DAG repos

```bash
oc create secret generic fugue-git-credentials \
  --from-literal=GIT_ASKPASS_TOKEN="ghp_your-github-pat"
```

### (Optional) HITL, identity, and documents adapter

These are off by default. Add the relevant block to the host's env when a team's
DAGs need them.

**Human-in-the-loop (approvals in Teams, in Telegram or in your own app).** Required when any DAG declares a
`humanReview` gate — HITL runs on the durable BullMQ-over-Redis queue backend
(no extra service; it reuses `REDIS_URL`). Setting the webhook URL, `BOT_APP_ID`
with its credential, the three Telegram settings or `HITL_REVIEWS_VIA_API` enables HITL; a
`humanReview` DAG is refused with 501 when no transport is configured. See
[`hitl-teams.md`](./hitl-teams.md), [`hitl-telegram.md`](./hitl-telegram.md) and
[`hitl-own-app.md`](./hitl-own-app.md).

| Env var | Required | Purpose |
|---------|----------|---------|
| `TEAMS_WEBHOOK_URL` | webhook transport | Teams Incoming Webhook (Workflows) URL — must be `https://` |
| `TEAMS_WEBHOOK_TEAM` | webhook transport | The one owning team this webhook channel belongs to; cards for another team are refused. Required with `TEAMS_WEBHOOK_URL` (#232) |
| `HITL_APPROVAL_BASE_URL` | webhook transport | Public host URL for the card's link: a review opens `<base>/runs/<id>/review`, a re-authorization or failure notice `<base>/runs/<id>` |
| `REVIEW_PAGE_CLIENT_ID` | optional | Public realm client of the review page at `<base>/review`, which cards then link to. Works on a single-tenant host and on a multi-tenant supervisor (which serves it before authentication). Requires `REALM_JWT_ISSUER` and `HITL_APPROVAL_BASE_URL`, both https; see [`hitl-teams.md`](./hitl-teams.md#the-review-page) |
| `BOT_APP_ID` | bot transport | Bot Framework / Entra app (client) id — takes precedence over the webhook |
| `BOT_APP_CERTIFICATE_PATH` | bot transport, or the password | PEM file with the bot's certificate and private key, readable by the host alone. Mount it as a directory: Kubernetes does not update a `subPath` mount when the secret changes |
| `BOT_APP_PASSWORD` | bot transport, or the certificate | Bot app client secret |
| `BOT_TOKEN_URL` | optional | Override the BF token endpoint (single-tenant bots) — must be `https://` |
| `HITL_APPROVER_GROUPS` | bot transport, or `HITL_APPROVER_TEAMS` | JSON map from Entra group id to team ids: its members approve in Teams for those teams (ADR-0128). Needs the tenant's `BOT_TOKEN_URL` and two Graph permissions; the host refuses to boot with both settings |
| `HITL_APPROVER_TEAMS` | bot transport, or `HITL_APPROVER_GROUPS` | JSON map from user object id to team ids, kept by hand |
| `HITL_TELEGRAM_BOT_TOKEN` | Telegram transport | The bot's token. Sensitive. Refused beside a Teams transport and on a multi-tenant host. The host calls `https://api.telegram.org`, and nothing calls the host (ADR-0138) |
| `HITL_TELEGRAM_CHATS` | Telegram transport | JSON map from team id to chat id |
| `HITL_TELEGRAM_APPROVERS` | Telegram transport | JSON map from Telegram user id to team ids |
| `HITL_REVIEWS_VIA_API` | your own app | `true`: the host sends no reviews; an app reads them at `GET /reviews` (ADR-0142). Refused beside a Teams or Telegram transport |
| `HITL_RUN_TTL_SEC` | optional | How long a review can be decided (default 604800 = 7 days). A gate's own `decideWithinMs` can shorten it, never lengthen it (ADR-0144). Runs and decisions are kept for this setting plus one day, whatever a gate asks (ADR-0137) |
| `HITL_LOCK_TTL_SEC` | optional | Single-flight lock TTL per run slice (default 300). Renewed while the slice runs, so it is not a time limit. It is how long a run stands still after its host was killed |
| `HITL_WORKER_CONCURRENCY` | optional | Concurrent HITL run slices the worker processes (default 4). Each slice is admitted through the same global and per-DAG concurrency limit and circuit breaker as a synchronous run; at capacity or with the breaker open it is deferred and re-enqueued with a delay |

**Identity-scoped capabilities (per-agent Entra identity).** `REALM_JWT_ISSUER`
turns on the realm-JWT inbound mode and makes the host *brokered* (ADR 0097):
each brokered capability (`msgraph:*`, `dynamics:*`) is minted per node
through the agent's own realm assertion and its own Entra identity, in the
capability's declared authority mode (`app` or `delegated`, ADR 0094). The
realm never exchanges a user token. Each leg is switched on by its own keys
and stays dark and fail-closed until they are all set. The full key list,
with each key's leg and meaning, is the
[identity configuration table in `auth.md`](./auth.md#identity-configuration);
the operator's procedure is the provisioning runbook,
`docs/runbooks/entra-fugue-agents-provisioning.md` in the monorepo.

| Env var | Required | Purpose |
|---------|----------|---------|
| `REALM_JWT_ISSUER` | enables JWT mode and brokering | Issuer URL of the `fugue-platform` realm |
| `REALM_JWT_AUDIENCE` | optional | Audience the host must appear in (default `fugue-host`) |
| `REALM_JWKS_URL` | optional | Key-fetch URL for split-horizon networks; requires `REALM_JWT_ISSUER` |
| `AGENT_CLIENT_MAP` | brokered DAGs | DAG id → agent client id; an unmapped DAG is refused at run start |
| `AGENT_CLIENT_SCOPES` | optional | Fail-closed scope policy: JSON `{ clientId: ["provider:operation", …] }` — absent client/scope mints nothing |
| `KEYCLOAK_AGENT_CLIENT_CREDENTIALS` | realm mint leg | Agent client id → `{clientId, clientSecret}` for the agent's realm assertion (sensitive, never sent to Entra) |
| `KEYCLOAK_TOKEN_URL` | optional | https realm token endpoint; else derived from `REALM_JWT_ISSUER` |
| `ENTRA_TENANT_ID`, `ENTRA_AGENT_IDENTITIES` | Entra leg | The tenant, and agent client id → its own Entra identity |
| `ENTRA_IDENTITY_MODEL`, `ENTRA_AGENT_BLUEPRINTS` | Entra leg | `agent-id` or `app-registration` (no default); under `agent-id`, each agent client's own blueprint |
| `DELEGATED_CUSTODY_KEYS`, `DELEGATED_CLIENT_APPS`, `DELEGATED_SCOPE`, `DELEGATED_CUSTODY_MAX_SEC` | delegation leg | Custody keyring (sensitive), accepted client apps, required user-token scope, custody cap |
| `CAPABILITY_AUTHORITY` | optional | Capability → `app`, or `delegated` with its exact permissions, over the code catalog (ADR 0108) |
| `DYNAMICS_ORG_HOST` | `dynamics:*` capabilities | Bare Dataverse org host (e.g. `org.crm4.dynamics.com`); unset, a `dynamics:*` capability is refused with zero egress |

**Documents capability.** Required for DAGs declaring `requires: ["documents"]`
(the `fs` adapter is backed by `packages/adapter-fs` + `packages/document-source`,
both in the image; `ms-graph` by `packages/adapter-ms-graph`).

| Env var | Required | Purpose |
|---------|----------|---------|
| `DOCUMENTS_ADAPTER` | for `documents` DAGs | Adapter to wire (`fs` \| `ms-graph`) |
| `DOCUMENTS_FS_ROOT` | when `DOCUMENTS_ADAPTER=fs` | Root directory for the fs adapter (mounted volume / staged files) |
| `MSGRAPH_TENANT_ID` | when `DOCUMENTS_ADAPTER=ms-graph` | Azure app-registration tenant (directory) id |
| `MSGRAPH_CLIENT_ID` | when `DOCUMENTS_ADAPTER=ms-graph` | Azure app (client) id — app-only client credentials |
| `MSGRAPH_CLIENT_SECRET` | when `DOCUMENTS_ADAPTER=ms-graph` | Azure app client secret (never logged) |
| `MSGRAPH_BASE_URL` | optional | Graph base incl. `/v1.0` (sovereign clouds); the token scope derives from its origin unless `MSGRAPH_SCOPE` is set |
| `MSGRAPH_TOKEN_URL` | optional | OIDC v2.0 token-endpoint override (sovereign clouds) |
| `MSGRAPH_SCOPE` | optional | Graph resource scope override (default `<Graph origin>/.default`) |
| `MSGRAPH_REQUEST_TIMEOUT_MS` | optional | Per-request timeout for Graph + token calls (defaults 30 s / 15 s) |
| `MSGRAPH_RESOLVE_PATHS` | optional | `true` = resolve `sharePointPath` refs to driveItem ids by folder-walk (for tenants whose Graph backend rejects item-path URLs — peterstorm/fugue#36). Default `false` |

<a id="postgres-capability"></a>
**Postgres capability.** Required for DAGs declaring `requires: ["db"]`
(`packages/adapter-pg`, in the image).

| Env var | Required | Purpose |
|---------|----------|---------|
| `POSTGRES_URL` | for `db` DAGs | `postgres://user:password@host[:port]/database` (sensitive). Percent-encode special characters in the password. `host`, `port`, `user` and `password` parameters are refused: they would override the URL. Add `?sslmode=require`, or stricter, when the database is on another machine |
| `POSTGRES_POOL_MAX` | optional | Connections per process, default 10 |

The host creates its pool lazily: boot does not dial Postgres, and the first
query opens the connection. A failed dial fails that query and the next one retries.
The host logs only the host and database name.

Unlike `documents` and `oracle`, `db` can write, and every DAG on the host uses
the same role. Grant that role only what those DAGs need. On a multi-tenant host,
put `POSTGRES_URL` in each tenant's own secrets file, not in the platform secret:
every worker inherits the platform's settings, so one URL there would give every
tenant the same database.

---

## Deploy the Host

```yaml
# fugue-host-deployment.yaml
apiVersion: apps/v1
kind: Deployment
metadata:
  name: fugue-host
  labels:
    app: fugue-host
    team: cx
spec:
  replicas: 1
  selector:
    matchLabels:
      app: fugue-host
  template:
    metadata:
      labels:
        app: fugue-host
        team: cx
    spec:
      containers:
        - name: fugue-host
          image: your-registry.example.com/fugue/host:0.2.0
          ports:
            - containerPort: 3000
          env:
            - name: DAGS_REPO_URL
              value: "https://github.com/your-org/cx-dags.git"
            - name: DAGS_REPO_BRANCH
              value: "main"
            - name: DAGS_POLL_INTERVAL_MS
              value: "30000"
            - name: PORT
              value: "3000"
            - name: LLM_PROVIDER
              value: "openai"      # team's chosen provider
            - name: MAX_GLOBAL_CONCURRENCY
              value: "50"
            - name: DEFAULT_DAG_CONCURRENCY
              value: "10"
            - name: FAN_CHILD_CONCURRENCY_MAX   # child-level: children of ONE map fan, not runs
              value: "8"
            - name: DEFAULT_DAG_TIMEOUT_MS
              value: "60000"
            - name: DRAIN_TIMEOUT_MS
              value: "30000"
          envFrom:
            - secretRef:
                name: fugue-host-secrets
          resources:
            requests:
              memory: "256Mi"
              cpu: "200m"
            limits:
              memory: "1Gi"
              cpu: "1000m"
          livenessProbe:
            httpGet:
              path: /health
              port: 3000
            initialDelaySeconds: 10
            periodSeconds: 10
          readinessProbe:
            httpGet:
              path: /readiness
              port: 3000
            initialDelaySeconds: 15
            periodSeconds: 5
          lifecycle:
            preStop:
              exec:
                command: ["sleep", "5"]
      # preStop (5) + DRAIN_TIMEOUT_MS (30) + teardown (15), with some room
      terminationGracePeriodSeconds: 60
---
apiVersion: v1
kind: Service
metadata:
  name: fugue-host
spec:
  selector:
    app: fugue-host
  ports:
    - port: 3000
      targetPort: 3000
```

```bash
oc apply -f fugue-host-deployment.yaml
```

### Outside a container

A host opens its port on every interface of the machine. A container needs that. On a machine without a firewall it
also puts the whole API on the local network, `POST /admin/teams` included, with only the tokens in front of it.
Set the one address it should answer on:

```bash
BIND_ADDRESS=127.0.0.1
```

It must be an IP address of the machine. The boot log names it: `HTTP server listening on address 127.0.0.1, port 3000`.

- It decides where the port is open, not who may use it: on an address of the local network, everybody there can reach
  the API. Use a loopback address, or one on a network you trust.
- Links in review messages start with `http://<BIND_ADDRESS>:<PORT>` unless `HITL_APPROVAL_BASE_URL` is set.
- The image's health check asks `localhost`, so leave `BIND_ADDRESS` out in a container.
- A supervisor uses it for its own port. Its workers listen on Unix sockets.

---

## Expose via Route

```bash
oc create route edge fugue-host \
  --service=fugue-host \
  --port=3000 \
  --insecure-policy=Redirect

FUGUE_URL=$(oc get route fugue-host -o jsonpath='{.spec.host}')
echo "Host available at: https://$FUGUE_URL"
```

---

## Verify the Deployment

```bash
# Pod running?
oc get pods -l app=fugue-host

# Logs
oc logs -l app=fugue-host --tail=20

# Health
curl https://$FUGUE_URL/health
# → {"status":"ok","timestamp":"...","failedAuditWrites":0}

# Readiness
curl https://$FUGUE_URL/readiness
# → {"ready":true,"dagCount":2,"phase":"ready"}
```

**Alert on a lost audit record.** When the log refuses an audit write, the
operation it records still stands, `/health` answers `degraded` with
`failedAuditWrites` above zero until the process restarts, and stderr gets one
JSON line with `"event":"audit-write-failed"` (ADR-0129). Alert on either. With
several tenants, use the line: the supervisor's `/health` never shows a refused
audit write, its own or a worker's.

---

## Provision the Team Token

After the host is running, provision the team (one-time):

```bash
curl -X POST https://$FUGUE_URL/admin/teams \
  -H "Authorization: Bearer $ADMIN_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "team": "cx",
    "label": "CX team production"
  }'
```

Response:
```json
{
  "ok": true,
  "token": "fug_a3x8k9m2pL4vR8nT1wF6jH3cY5aD0gEabc123xyzQ_dK-abcdef",
  "team": "cx",
  "label": "CX team production"
}
```

> ⚠️ **Save the token immediately.** Shown once. Store it as a secret for the team's applications.

```bash
# Store for the team's apps
oc create secret generic fugue-token \
  --namespace=cx-apps \
  --from-literal=FUGUE_TOKEN="fug_a3x8k9m2pL4vR8nT1wF6jH3cY5aD0gEabc123xyzQ_dK-abcdef"
```

---

## Add a DAG

### 1. Create the DAG in the team's repository

```bash
cd team-dags-repo
mkdir -p dags/cx/customer-summary/prompts
```

### 2. Write dag.ts

```typescript
// dags/cx/customer-summary/dag.ts
import { z } from "zod";
import type { DagRegistration } from "@fuguejs/host/contract";
import { defineDag, createFetchNode, createLlmNode, DAG_INPUT } from "@fuguejs/framework";

const InputSchema = z.object({ customerId: z.string().min(1) });

const fetch = createFetchNode({
  id: "fetch-crm",
  inputSchema: z.object({ customerId: z.string() }),
  outputSchema: z.object({ customer: z.any() }),
  fetch: async (input, ctx) => ({
    ok: true, value: { customer: { name: "Alice", id: input.customerId } },
  }),
});

const summarize = createLlmNode({
  id: "summarize",
  inputSchema: z.any(),
  outputSchema: z.object({ summary: z.string() }),
  promptName: "summary",
  model: "gpt-4o-mini",    // team chooses their model
  buildInput: (input) => ({ customerName: input.customer.name }),
});

const dag = defineDag({
  id: "customer-summary",
  nodes: { "fetch-crm": fetch, "summarize": summarize },
  edges: [
    { from: DAG_INPUT, to: "fetch-crm" },   // feed the request into the root (0.2.0)
    { from: "fetch-crm", to: "summarize" },
  ],
  outputNodeId: "summarize",
});

const registration: DagRegistration = {
  dag,
  inputSchema: InputSchema,
  config: { timeoutMs: 90_000, maxConcurrent: 5 },
  meta: { description: "Summarizes customer data", version: "1.0.0" },
};

export default registration;
```

### 3. Add prompt template

```text
# dags/cx/customer-summary/prompts/summary.txt
Customer: {{customerName}}

Summarize this customer's account status in 2-3 sentences.
```

### 4. Add fugue.yaml

```yaml
# dags/cx/customer-summary/fugue.yaml
team: cx
owner: platform-team
```

### 5. Push

```bash
git add dags/cx/customer-summary/
git commit -m "feat: add customer-summary DAG"
git push origin main
```

### 6. Wait for sync (default 30s)

```bash
oc logs -l app=fugue-host -f | grep "sync\|loaded\|customer-summary"
```

### 7. Verify

```bash
curl -H "Authorization: Bearer $ADMIN_TOKEN" https://$FUGUE_URL/dags | jq '.dags[]'
```

---

## Execute a DAG

```bash
curl -X POST https://$FUGUE_URL/dags/customer-summary/run \
  -H "Authorization: Bearer fug_<team-token>" \
  -H "Content-Type: application/json" \
  -d '{"customerId": "cust-001"}'
```

**Success (200):**
```json
{
  "ok": true,
  "data": { "summary": "Alice has been a customer since..." },
  "runId": "f644de42-2085-44cf-880d-e9efd659c590",
  "durationMs": 3200
}
```

---

## Multiple Teams

Deploy one host instance per team. They share nothing except the container image.

```
┌─────────────────────────────┐  ┌─────────────────────────────┐  ┌──────────────────────────────┐
│ fugue-cx (OpenShift project)│  │ fugue-leads (OS project)    │  │ fugue-billing (OS project)   │
│                             │  │                             │  │                              │
│ LLM_PROVIDER=openai        │  │ LLM_PROVIDER=anthropic      │  │ LLM_PROVIDER=azure           │
│ OPENAI_API_KEY=sk-cx-...   │  │ ANTHROPIC_API_KEY=sk-ant-.. │  │ AZURE_OPENAI_API_KEY=...     │
│ DAGS_REPO=org/cx-dags      │  │ DAGS_REPO=org/leads-dags    │  │ DAGS_REPO=org/billing-dags   │
│ Redis: fugue-redis-cx      │  │ Redis: fugue-redis-leads    │  │ Redis: fugue-redis-billing   │
│                             │  │                             │  │                              │
│ Team token: fug_cx-...     │  │ Team token: fug_leads-...   │  │ Team token: fug_billing-...  │
└─────────────────────────────┘  └─────────────────────────────┘  └──────────────────────────────┘
```

**What each team controls:**
- Their LLM provider and API key (and therefore billing)
- Their model choices (per-node in dag.ts)
- Their DAG repository
- Their concurrency/timeout tuning

**What the platform team controls:**
- The admin token (per instance or shared across instances)
- The container image version (rolling upgrades)
- Resource limits and scaling
- Network policy (which services can reach each host)

### Shared vs separate DAG repos

**Separate repos** (recommended): Each team owns their repo. Clear ownership.

**Shared repo**: All teams' DAGs in one repo (e.g., `dags/cx/...`, `dags/leads/...`). Each host instance syncs the full repo but only serves DAGs matching the provisioned team name. Works but team auth prevents accidental cross-team access.

---

## Monitoring & Troubleshooting

### Structured JSON logging

```json
{"level":"info","msg":"Sync complete: 3 DAGs loaded","sha":"abc123","loaded":3,"errors":0,"ts":"2026-06-09T..."}
{"level":"warn","msg":"DAG load failed (isolated)","error":{"kind":"dag-validation-failed"},"ts":"..."}
```

### Key log messages

| Level | Message | Meaning |
|-------|---------|---------|
| `info` | `Host fully booted and ready` | Startup complete |
| `info` | `Sync complete: N DAGs loaded` | Successful sync |
| `warn` | `DAG load failed (isolated)` | One DAG broken, others fine |
| `warn` | `Git pull failed` | Git unreachable; serves stale |
| `warn` | `Redis liveness probe failed` | Redis lost; host degrades |
| `info` | `Redis recovered` | Redis back; host auto-recovers |
| `error` | `Redis is unreachable — host cannot start` | Fatal at boot |
| `warn` | `Downstream answered with an error status; …` | Graph or Dataverse refused or failed a capability call; the line holds the upstream code and message the caller does not see ([details](#http-response-hardening)) |
| `error` | `host: DAG run failed` | A sync run failed at 500 or 503; the caller got the generic message. Holds `dagId`, `runId`, `kind` and `detail` ([details](#http-response-hardening)) |
| `error` | `hitl: run failed` | An execution slice settled a durable run failed at 500 or 503; logged once. Holds `runId`, `dagId`, `kind` and `detail` |
| `info` | `hitl: run deferred by execution admission` | A durable run's slice met a full concurrency limit or an open breaker and was re-enqueued with a delay; holds `runId`, `reason` and `delayMs` |
| `error` | `Host error in run-dag handler` | A host refusal at 500 or 503 before or around a run (`circuit-open`, `dag-disabled`, a HITL enqueue failure); holds `kind`, `detail` and `dagId` |
| `error` | `[supervisor] request refused with a server fault` | Multi-tenant: the supervisor refused at 500 or 503 (a worker it could not reach, the token store down); holds `kind` and `detail` |
| `error` | `[auth-middleware] Token store unavailable` | Redis could not resolve a bearer; the caller got 503 `auth-service-unavailable` |

### Common issues

| Symptom | Cause | Fix |
|---------|-------|-----|
| Won't start | Missing `ADMIN_TOKEN` or `REDIS_URL` | Check secrets |
| Readiness 503 | DAG repo clone failed | Check `DAGS_REPO_URL`, git creds |
| DAG not appearing | Path doesn't match `dags/{team}/{name}/dag.ts` | Fix directory structure |
| 401 on DAG calls | Token invalid or revoked | Re-provision team |
| 429 | Concurrency limit hit | Increase `maxConcurrent` in fugue.yaml |
| 429 `fan-budget-refused` | A map fan's whole-fan projection says its remaining children cannot fit the DAG's `llmBudget` | Push the DAG with a larger `llmBudget`, or lower the fan's width. A resumed run of the same fan stays refused until a ceiling is raised ([details](#resume-after-a-refusal)) |
| 422 `request-rejected` | The DAG refused the caller's request on purpose; `details.field` names the field | Fix the request. Not a host fault: it never trips the breaker |
| 500 or 503 `An unexpected error occurred` | A run failed (a node crashed, a provider was unreachable) | Find the body's `runId` in the `host: DAG run failed` or `hitl: run failed` log line ([details](#http-response-hardening)) |
| 503 `circuit-open` | Circuit breaker open after repeated run failures | Wait for `Retry-After` (30s by default) or push a fix |
| 503 `dag-disabled` | The DAG is registered but disabled | Read the reason in the `Host error in run-dag handler` log line |

---

## Map Fan Concurrency

A runtime-width `map` node (a **fan**) runs a child DAG once per input item. The
operator controls how many of a fan's children may run at once with one host-wide
setting:

| Variable | Default | Level | Bounds |
|---|---|---|---|
| `FAN_CHILD_CONCURRENCY_MAX` | `8` | child | Children of **one map fan**, inside one run |
| `MAX_GLOBAL_CONCURRENCY` | `50` | run | Concurrent DAG runs across the host |
| `DEFAULT_DAG_CONCURRENCY` / `fugue.yaml` `maxConcurrent` | `10` | run | Concurrent runs of one DAG |

These are different knobs. Raising `maxConcurrent` never speeds up a fan, and
`FAN_CHILD_CONCURRENCY_MAX` never admits more runs.

### Effective concurrency

- **Authoring.** The DAG author sets `childConcurrency` on the map node. It
  defaults to `1`, which means sequential.
- **Effective value.** The fan runs at **effective concurrency**
  `C = min(childConcurrency, FAN_CHILD_CONCURRENCY_MAX)`.
- **Clamping.** When the authored value is higher than the cap, the host logs one
  warning and emits one `fan-start` observer event with `clamped: true`. Both name
  the fan, the authored value and the effective value.
- **Validation.** `FAN_CHILD_CONCURRENCY_MAX` must be a positive integer. Any other
  value fails startup with an error naming the setting.
- **Sequential fallback.** `FAN_CHILD_CONCURRENCY_MAX=1` is valid and forces every
  fan on the host to run sequentially. It is the switch to reach for if concurrent
  fans misbehave against a provider. It switches concurrency off, not budget
  projection: an unbudgeted fan then behaves as in earlier releases, but a budgeted fan
  still projects the whole fan, so it may refuse earlier than the per-call meter
  alone would, and it then writes a refusal seed
  ([below](#resume-after-a-refusal)).
- **No overrides.** The setting is host-wide only. There is no per-tenant value
  and no per-run override.

**Sizing.**

- **Provider rate limits.** Concurrency multiplies across the levels. Up to
  `MAX_GLOBAL_CONCURRENCY` runs, each running a fan of up to C children, can be
  calling the LLM provider at once. Size provider rate limits and quotas for that
  product, or lower the cap. The host does no cross-fan or tenant-level rate
  limiting.
- **Nested maps** are refused at DAG load in this release, so one fan contributes
  at most C concurrent children. When nested fans ship, a two-level fan's peak
  will be bounded by the product of both levels' effective concurrencies
  (`C_outer × C_inner`), and each level is capped by `FAN_CHILD_CONCURRENCY_MAX`.
- **Static siblings** of an authored fan-out wave are not governed by this setting.

### Budget projection and overshoot

For a DAG with an `llmBudget`, each fan projects its own spend:

- **Probe batch.** The first `min(C, remaining)` children run unprojected.
- **Projection.** Before every later dispatch, the fan checks
  `settled + remainingChildren × perChildEstimate` against each budgeted ceiling.
  It refuses when a ceiling would be breached.
- **Refusal.** The run fails with `fan-budget-refused` (HTTP 429). The error names:
  - the axis and ceiling;
  - the per-child estimate and the estimator applied;
  - the effective concurrency;
  - the completed and remaining counts;
  - whether the figures are a lower bound.
- **No cancellation.** Children already in flight are not cancelled. They finish
  and are saved.

C is the effective concurrency. M is the largest measured per-child spend, which is
never below a child's true cost. With the default `largest-seen` estimator:

- **(a)** Spend after the refusal decision is ≤ (C−1) × M.
- **(b)** With no cost spike, dispatches after the probe batch never exceed a
  ceiling. Total post-probe overshoot is therefore ≤ (C−1) × M.
- **(c) Probe carve-out.** The unprojected probe batch is bounded by C × M, and by
  the host per-call meter.
- **(d) Cost spike.** A child costing more than the estimate in force when it was
  admitted is bounded only by the host per-call meter.

With a percentile estimator (`p50`, `p90`, `p95`), (a) still holds but (b) is
**best effort only**. The host per-call meter remains the hard stop for every call
under every estimator.

### Resume after a refusal

A refusal is persisted as a **refusal seed** in the run's Redis checkpoint node
hash, as field `fan-seed@<mapNodeId>@0@<epoch>`. Fan completions are stored
alongside it as `dag@…` fields.

**Which runs this affects.**

- **Synchronous runs.** A synchronous HTTP run is never resumed. It returns the
  429, and a new request is a new run with no seed.
- **Settled durable runs.** The host records a durable (HITL) run that settled
  with `fan-budget-refused` as **failed** and does not retry it.
- **Interrupted durable runs.** The seed governs any later re-execution of the
  same run in the same execution epoch. Two cases:
  - a replacement worker resumes a slice that was interrupted (for example a pod
    restart) after the refusal but before the failure was recorded;
  - an embedder resumes the run through the framework's resumable entry point.

  In both cases the fan reads the seed **before dispatching anything**.

**The refusal is sticky until a redeploy raises a ceiling.**

- **Without a raise.** A pod restart, a host upgrade, or a DAG push with an equal
  or lower budget refuses again: the same `fan-budget-refused`, **zero** children
  dispatched, and a `fan-refused` event with `sticky: true`.
  - Run ceilings come only from the DAG's budget configuration, and a caller can
    only tighten them.
- **Raising the budget.** Push a DAG revision with a larger `llmBudget`. The next
  resume of that run projects before every dispatch, skips the probe batch, and
  reuses every saved child.
  - Budget and concurrency changes do not alter the DAG fingerprint, so saved
    children stay valid across that redeploy.
  - If the raise is still not enough, the fan refuses again with a refreshed seed.
- **Reroute.** A HITL reroute that re-runs the fan starts a new execution epoch.
  The old seed is ignored, and the fan probes afresh.
- **Do not delete seeds.** Do not delete `fan-seed@…` fields to "unstick" a run.
  The seed is what keeps a resume from spending another probe batch past the
  ceiling. Raise the budget instead.

The full decision record, ADR-0090 (concurrent fan scheduling), lives in the
repository's `docs/adr/`.

---

## Scaling

### Single instance (default)

The host is designed as a single-instance, in-memory state system:
- Circuit breakers, concurrency counters — all in-memory
- Simple, no distributed coordination needed

### Horizontal scaling (high traffic)

Deploy multiple replicas. Each independently:
- Syncs from git
- Tracks its own circuit breakers (per-instance)
- Enforces concurrency limits (per-instance, so effective limit = `MAX_GLOBAL_CONCURRENCY × replicas`)

### Resource sizing

| Load | Replicas | CPU | Memory |
|------|----------|-----|--------|
| Light (<10 RPS) | 1 | 200m-500m | 256Mi-512Mi |
| Medium (10-50 RPS) | 2 | 500m-1000m | 512Mi-1Gi |
| Heavy (>50 RPS) | 3+ | 1000m+ | 1Gi+ |

---

## Upgrading

### Host upgrades (rolling)

```bash
podman build -f packages/host/Dockerfile -t your-registry.example.com/fugue/host:0.2.0 .
podman push your-registry.example.com/fugue/host:0.2.0

oc set image deployment/fugue-host fugue-host=your-registry.example.com/fugue/host:0.2.0
oc rollout status deployment/fugue-host
```

**What happens to runs.** On SIGTERM the host finishes its open requests and its
running slices, for at most `DRAIN_TIMEOUT_MS` in all. A slice that is still going
then is handed over: its `ctx.signal` aborts, and once the step has returned the next
host resumes the run from its last checkpoint (ADR-0134). The step that was cut off
runs again from its start, so a step with an outside effect needs its idempotency key.
A step that ignores `ctx.signal` keeps the old host waiting until it is done, its
`config.timeout` is up or the host is killed. Its result is saved if it finishes.

This needs 0.20.0 or newer on the host that stops. When 0.19.0 or older is
stopped it waits for the step, and the last row below applies if it is killed first.
That includes the first upgrade away from it.

On a multi-tenant host the last two rows need 0.21.0 or newer on the pod that starts.
An older one starts no worker for the runs it finds, so after a rollback they can stand
still until their tenant is busy again (ADR-0135).

| The run is | What an upgrade or a rollback does to it |
|---|---|
| waiting for a review or for re-authorization | Nothing. It is approved or rejected on the new host. A host that is down when a review closes has a day to come back and end the run (ADR-0137) |
| running, and done within `DRAIN_TIMEOUT_MS` | Finishes on the old host |
| running for longer | Continues on the new host, from its last checkpoint |
| running when the host is killed outright | Continues on another host once its lease expires, up to `HITL_LOCK_TTL_SEC` later |

Give the pod time for this: `terminationGracePeriodSeconds` has to cover the
pre-stop sleep, `DRAIN_TIMEOUT_MS` and 15 seconds of teardown. Below that the
last row applies instead of the third.

**Versions that can share a Redis.** Old and new hosts run side by side during a
rollout, and a rollback puts the old one back. This was tested with the published
packages, in both directions, with runs started, approved and rejected on either side:

| From | To 0.30.0 and back |
|---|---|
| 0.8.1, 0.9.4, 0.12.0, 0.15.0, 0.18.1, 0.19.0, 0.20.0, 0.21.0, 0.22.0, 0.23.0, 0.24.0, 0.25.0, 0.26.0, 0.27.0, 0.28.0, 0.29.0 | Works |
| 0.7.x | Waiting runs are lost: let every run finish or be decided first. A run left behind is reported as corrupt until it expires |

One case does not carry over between 0.9 or older and 0.10 or newer: a run stopped
in the middle of a map whose items hold a `Date`, `Map` or `Set`. It fails when it
resumes. Let such maps finish first.

A run that ended because nobody decided its review (`review-expired`, 0.23.0) cannot
be read by an older host. After a rollback its status poll is an error until the
record expires. Other runs are not affected.

A run with a decision or an approval made in Telegram (ADR-0138, 0.24.0) cannot be
read by an older host either. Let such runs finish before a rollback.

A run that 0.29.0 continued past a changed schema (ADR-0143) continues on an older
host too, but there a reroute can have the output from before the change read again.
When you roll back the host and not the DAG, let such runs finish first, or do not
reroute them.

A run that waits at a gate with its own deadline (ADR-0144, 0.30.0) can be decided on an
older host too, but there it stays open for the host's own limit, `HITL_RUN_TTL_SEC`.
A run that an older host stops at a gate has no deadline of its own, also after the host
is on 0.30.0 again.

**Check before moving a host from 0.12 or older:**

- `BOT_APP_ID` is the app's GUID, and each tenant that reviews in Teams names its
  bot's id in its tenant record (`teamsBotAppId`, ADR-0132).
- `REDIS_URL` sets no `replyMapping` other than `legacy`.
- `THIN_INIT_SHUTDOWN_GRACE_MS` is unset, or at least `DRAIN_TIMEOUT_MS` plus 15 seconds.
- `ENTRA_CLIENT_ID` is unset. The host refuses to start with it.

The changelog's **Changed** entries between the two versions have the rest.

### DAG upgrades (no restart)

Push to the DAG repo. Host auto-syncs within `DAGS_POLL_INTERVAL_MS`. No restart needed.

---

## HTTP Response Hardening

**No response is cacheable.** Every response carries `Cache-Control: no-store`:
data, errors and 404s, on the host and on the multi-tenant supervisor, whose
proxied worker responses are marked too. Run results, `GET /runs/:runId` polls,
manifests, `/dags` listings and error bodies can carry user data or DAG output,
so a shared cache, a proxy or a browser's history must never keep them. Do not
let an edge route or proxy override the header.

**Downstream refusals name a status and a code, never the upstream's words.**
When Microsoft Graph or Dataverse refuses a capability call, the caller's 403
`downstream-denied` reason is `Graph denied (HTTP <status>, <code>)`, or
`Dataverse denied (…)` for `dynamics:read`. The code
is the upstream's error code only when it is a short token
(`[A-Za-z0-9_.-]`, 1 to 64 characters), else it is left out: `Graph denied (HTTP <status>)`.
The upstream's message can name a tenant, a mailbox, a resource or a policy, so
it goes only to the operator log: a `warn` line
`Downstream answered with an error status; …` carrying the method, the URL path
(no query string), the status, and the upstream code and message, each cut to
500 characters. The bearer, the request body and the rest of the response body
are never logged.

**A run's failure tells the caller only what its class allows.** A run that
fails at 500 (a crashed node, a `validation` fault in the DAG's data flow, any
other execution failure) or at 503 (`infra-unreachable`: a provider could not
be reached) answers the generic message `An unexpected error occurred`, with
the error kind, `dagId` and `runId` and no `details`:

```json
{ "ok": false, "error": "node-crash", "message": "An unexpected error occurred",
  "dagId": "customer-summary", "runId": "f644de42-2085-44cf-880d-e9efd659c590" }
```

The detail (the failing node, the crash message, a retry's last error) goes to
the operator log at `error`, keyed by the same run id: `host: DAG run failed`
for a sync run, with `dagId`, `runId`, `kind` and `detail`; `hitl: run failed`
for a durable (HITL) run, logged once when an execution slice settles the run
failed, with the same fields. A durable run settled failed outside a slice has
its own line: `hitl: corrupt checkpoint — settling run failed`, or
`hitl: run processing threw — abandoning the run`. Ask a caller for the `runId` and search the log for it. An answer
the caller can act on keeps its own line: a 403 refusal, a 401, 409, 502 or 503
identity cause, a 429 budget limit (which names the node, so the caller knows
whose budget to raise), and a 422 `request-rejected`, whose message is the DAG
author's own, with the field at fault in `details.field`. A run its reviewer
rejected keeps their reason and is not logged as failed. A failed run polled
at `GET /runs/:runId` answers the same way. The full table is in ADR 0112
(`docs/adr/` in the monorepo).

**A sync run's id is a correlation id, not a handle.** The `runId` in a
synchronous answer (200, 408, and every run-failure body) names the run in the
operator log. The host does not store a sync run, so `GET /runs/:runId` cannot
find it. Only a durable run's id, from its `202`, can be polled.

**An open circuit refuses before anything runs.** When a DAG's breaker is open,
`POST /dags/:id/run` answers 503 `circuit-open` with the generic message and a
`Retry-After` equal to the breaker's cooldown, rounded up to whole seconds: the
DAG's `circuitBreaker.resetTimeoutMs` when it sets one, else
`CIRCUIT_BREAKER_COOLDOWN_MS` (30 seconds by default). The refusal comes after
admission and the concurrency check and before the run starts: the concurrency
slot is given back, no delegated authority is established, no node runs and no
run is stored, so the body carries no `runId`. The refusal is logged as
`Host error in run-dag handler` with `kind: "circuit-open"` and the DAG id. The
breaker guards synchronous runs and HITL execution slices alike. A HITL run is
queued before it; when a slice is admitted with the breaker open (or a limit full),
the run is deferred and re-enqueued with a delay instead of being refused, so no
`circuit-open` response is produced for it.

**The supervisor answers the same way.** In the multi-tenant topology, the
supervisor's own refusals carry a generic message at 500 or 503 too (a worker
that cannot be spawned, the token store unreachable) and log the detail as
`[supervisor] request refused with a server fault`, with `kind` and `detail`.
Its 4xx refusals keep their messages.

**`/readiness` tells an unauthenticated caller how many DAGs are loaded.** The
probe is unauthenticated by design, for the kubelet. On a serving host it
answers `{"ready":true,"dagCount":<n>,"phase":"ready"}`; while booting or
draining, 503 with `dagCount: 0` (the supervisor's own `/readiness` answers
`{ready, phase}` only). Anyone who can reach the path learns the size of the
deployed inventory, and, with a public DAG repository, which workload this is.
The kubelet calls the probe on the pod's IP, not through the Route, so an
operator who wants to hide the count can refuse `/readiness` and `/health` at
the edge (a gateway path rule, or a dedicated Route for those paths restricted
to internal sources) without breaking the probes.

**A wrong team token costs a token-store lookup, and a Redis outage answers 503.**
Every `fug_`-shaped bearer that is not the admin token is digested and looked
up in the Redis token store before it is refused. A bearer that is neither the
admin token, a JWT taken by the realm JWT path, nor `fug_`-shaped is refused
401 without a lookup (ADR 0113). So, for a `fug_`-shaped bearer:

- an unknown token's 401 (`Invalid bearer token`) takes measurably longer than
  the 401 for a missing header, which needs no lookup;
- when Redis cannot answer, the lookup fails closed: 503
  `auth-service-unavailable` (`Authentication service temporarily unavailable`)
  instead of 401, logged as `[auth-middleware] Token store unavailable`. The
  supervisor answers 503 with the generic message and logs
  `[supervisor] Token store unavailable`.

The 503-versus-401 split is correct: a host that cannot check a token must not
call it invalid. Its side effect is that an unauthenticated peer can tell when
the token store is down. The timing difference is the only other signal; the
answer bodies name nothing about Redis. If that matters for a deployment, keep
the host off networks it does not serve (NetworkPolicy, no public Route for
internal-only hosts) and rate-limit unauthenticated and failed requests at the
edge, which bounds how often a peer can sample either signal.

---

## Token-Store Keyring

`FUGUE_TOKEN_STORE_KEYS` keys the team-token store's digests: an HMAC-SHA256 of
each token under a key derived per tenant from the active kid's key (ADR 0113).
`FUGUE_TOKEN_STORE_LEGACY_READ` (default `true`) keeps unkeyed SHA-256 records
readable. Under the supervisor, set both on the `fugue-host` container, and
every worker inherits them. The reference manifest
(`deploy/multi-tenant-openshift.yaml`) wires the keyring only; add a
`FUGUE_TOKEN_STORE_LEGACY_READ` env entry to turn legacy read off.

Every boot logs the posture and a census of the store's team records:

| Log line (prefix `[token-store]`) | Level | Meaning |
|---|---|---|
| `team-token digests are unkeyed SHA-256 (FUGUE_TOKEN_STORE_KEYS unset)` | warn under the supervisor and its workers, info on a single-tenant host | No keyring: enable one (below) |
| `team-token digests are HMAC-SHA256 under kid '<kid>', per tenant; ...` | info | The keyring is in force |
| `all N team-token records are under the active digest` | info | Nothing awaits migration |
| `N of M team-token records await migration to the active digest` | info | Those tokens are read and move on their next use |
| `N of M team-token records are under a digest this host does not read` | warn | Those tokens no longer authenticate: restore the key, or re-issue them |
| `Could not count the team-token records at boot` | warn | The census read failed; the store still serves, and the next boot counts again |

### Enabling the keyring on a host that has tokens

1. Generate the keyring ([Create Secrets](#generate-the-token-store-keyring))
   and restart. Leave `FUGUE_TOKEN_STORE_LEGACY_READ` unset (true).
2. Every existing token keeps working: a lookup reads the HMAC digest and the
   SHA-256 digest, and a hit under SHA-256 moves the record to the HMAC digest
   in one guarded Redis transaction (`Migrated a team-token record to the active
   digest`). New tokens (`POST /admin/teams`, bootstrap seeding) are written
   under the HMAC digest only.
3. Watch the boot census. When it reports no record awaiting migration, set
   `FUGUE_TOKEN_STORE_LEGACY_READ=false` and restart: an unknown token then
   costs one Redis read fewer. A token nobody presents never migrates; to
   finish without waiting, re-issue it (revoke and create, or rotate it in the
   bootstrap secret).

`FUGUE_TOKEN_STORE_LEGACY_READ=false` without a keyring refuses the boot: an
unkeyed store reads only SHA-256 records.

### Rotating the key

1. Add a new kid and make it `active`; keep the old kid in `keys`:
   `{"active":"2027-06","keys":{"2026-12":"<old>","2027-06":"<new>"}}`.
   Restart.
2. Records under the old kid stay readable and move to the new kid as their
   tokens are used. New records are written under the new kid.
3. When the boot census reports no record awaiting migration, remove the old
   kid and restart. Removing it earlier strands the records still under it:
   the census reports them as unreadable, and their tokens stop authenticating
   until the kid is restored or the tokens are re-issued.

If a key leaked, rotate at once. Anyone holding the leaked key and a Redis dump
can match a token they already hold, as with unkeyed digests, so remove the
leaked kid as soon as the census allows, or remove it immediately and re-issue
the tokens it strands.

---

## Security Checklist

- [ ] `ADMIN_TOKEN` is 32+ chars of random data, stored in OpenShift secret
- [ ] Team token distributed via secure channel (Vault, 1Password, K8s secrets)
- [ ] Redis has a password and is not exposed outside the cluster. Anyone who
      can read it reads the token store's grants (team, label, creation time)
      and its digests. The host
      and the supervisor warn at boot when `REDIS_URL` presents no password to
      a non-loopback host (`redis-credential-posture.ts`); a boot log with that
      warning fails this item
- [ ] `FUGUE_TOKEN_STORE_KEYS` is set from a secret, and a copy is kept where
      the platform keeps secrets. Without it the token store's digests are
      unkeyed SHA-256: anyone who can read Redis can match a team token they
      hold against the store (ADR 0113). A boot log line `team-token digests are
      unkeyed SHA-256` fails this item, and so does a census warning that
      records are under a digest the host does not read
- [ ] Route uses TLS (edge termination). Every caller sends a bearer token, so
      no path reaches the host over plain HTTP from outside the pod network: no
      NodePort or open port-forward, and a dev listener stays on a lab segment.
      `--insecure-policy=Redirect` still lets a misconfigured client send one
      cleartext request; the insecure policy None refuses it
- [ ] `/readiness` and `/health` refused at the edge if the deployed DAG count
      must not be public ([details](#http-response-hardening))
- [ ] Unauthenticated and failed requests rate-limited at the edge
- [ ] DAGs repo has branch protection (no force-push to main)
- [ ] Container runs as non-root (built into Dockerfile)
- [ ] Resource limits set
- [ ] Network policy or a firewall restricts who can reach the host; on a machine
      with neither, `BIND_ADDRESS` is a loopback address or one on a trusted
      network ([details](#outside-a-container))
