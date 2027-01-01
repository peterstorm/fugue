/**
 * The HITL world of an unbrokered host (no REALM_JWT_ISSUER): no realm user
 * and no capability brokering, so every request is the admin's.
 *
 * It serves host.ts's own router composition (createRouter over
 * buildRouterDeps and createHostRuntime) and boots the code catalog host.ts
 * parses when none is handed (bootCapabilityCatalog). It stands on the same
 * identity wiring, HITL run path and forwarder as the brokered world
 * (hitl-world.ts) and answers the same requests: start, status, approve.
 * Review cards are rendered by the production webhook notifier, faked only at
 * WebhookHttp.
 */

import { composeRunAuthorityWiring } from "../../../adapters/run-authority-wiring.js";
import { freeze } from "../../../domain/registry.js";
import type { RegisteredDag } from "../../../domain/registry.js";
import { createWebhookNotifier } from "../../../hitl/adapters/webhook-notifier.js";
import { bootCapabilityCatalog, buildRouterDeps, createHostRuntime } from "../../../host.js";
import { createRouter } from "../../../http/router.js";
import type { LogPort } from "../../../ports.js";
import { proxyToWorker } from "../../../supervisor/uds-proxy.js";
import { ADMIN_TOKEN, composeIdentityWiring, createForwarder, identityDeploymentOf, TEAM_A, tenantCheckedWorker, TENANT_ID } from "./acceptance-world.js";
import type { IdentityWiring } from "./acceptance-world.js";
import { createCapturingLogger } from "./capturing-sinks.js";
import type { CredentialLedger } from "./credential-sentinel.js";
import { BASE_URL, hitlSigners, sha, WEBHOOK_URL } from "./hitl-fixtures.js";
import type { Exchange } from "./hitl-fixtures.js";
import { composeHitlRunPath } from "./hitl-run-path.js";
import { identityDeploymentEnv } from "./identity-deployment.js";
import type { InMemoryRedis } from "./in-memory-redis.js";
import { createInProcessUdsTransport } from "./in-process-uds.js";
import { createRecordingWebhookHttp } from "./notifier-fakes.js";
import type { RecordingWebhookHttp } from "./notifier-fakes.js";
import { unwrap } from "./parse.js";
import type { WorldScope } from "./world-scope.js";

type UnbrokeredWorldOptions = {
  readonly dags: readonly RegisteredDag[];
  /** The wiring's audit channel. */
  readonly audit: LogPort;
  /** The Redis and credential ledger of an earlier host this one is a redeployment of. */
  readonly storage?: InMemoryRedis | undefined;
  readonly ledger?: CredentialLedger | undefined;
};

export type UnbrokeredWorld = Pick<IdentityWiring<unknown>, "storage" | "ledger" | "fakes"> & {
  readonly webhook: RecordingWebhookHttp;
  readonly startRun: (dagId: string) => Promise<Exchange>;
  readonly getRun: (runId: string) => Promise<Exchange>;
  readonly approve: (runId: string) => Promise<Exchange>;
  /** Idempotent. */
  readonly close: () => Promise<void>;
};

/** The start, status and approve routes, each as the admin. */
const adminRequests = (forward: (inbound: Request) => Promise<Exchange>): Pick<UnbrokeredWorld, "startRun" | "getRun" | "approve"> => {
  const headers = { Authorization: `Bearer ${ADMIN_TOKEN}`, "Content-Type": "application/json" };
  const post = (path: string, body: unknown): Promise<Exchange> =>
    forward(new Request(`${BASE_URL}${path}`, { method: "POST", headers, body: JSON.stringify(body) }));
  return {
    startRun: (dagId) => post(`/dags/${dagId}/run`, { query: "acceptance" }),
    getRun: (runId) => forward(new Request(`${BASE_URL}/runs/${runId}`, { headers })),
    approve: (runId) => post(`/runs/${runId}/approve`, { decision: "approve" }),
  };
};

export const buildUnbrokeredWorld = async (scope: WorldScope, options: UnbrokeredWorldOptions): Promise<UnbrokeredWorld> => {
  const identity = composeIdentityWiring({
    compose: composeRunAuthorityWiring,
    env: identityDeploymentEnv(identityDeploymentOf({ brokered: false, mappedDags: [] })),
    catalog: unwrap(bootCapabilityCatalog({}), "the boot catalog"),
    signers: await hitlSigners(),
    audit: options.audit,
    storage: options.storage,
    ledger: options.ledger,
  });
  const { config, logger, storage, ledger, fakes, wiring } = identity;
  // The host's live state, as host.ts creates it, made ready over the registered DAGs.
  const runtime = createHostRuntime(config, logger);
  runtime.hostState.set({ phase: "ready", registry: freeze(options.dags, sha, Date.now()), lastSyncAt: Date.now(), lastSyncSha: sha });
  const webhook = createRecordingWebhookHttp();
  const { sharedInfra, service, close } = composeHitlRunPath({
    identity,
    getHostState: runtime.hostState.get,
    notifier: createWebhookNotifier({ webhookUrl: WEBHOOK_URL, team: TEAM_A, approvalBaseUrl: BASE_URL }, webhook),
    audit: options.audit,
  });
  // No capability is connected on this host.
  const router = createRouter(buildRouterDeps({ config, sharedInfra, logger }, runtime, () => [], { wiring, routedTenant: TENANT_ID }, { hitl: service }));
  const { forward } = createForwarder(proxyToWorker, createInProcessUdsTransport(tenantCheckedWorker(router)), createCapturingLogger());
  return scope.track({ storage, ledger, fakes, webhook, ...adminRequests(forward), close });
};
