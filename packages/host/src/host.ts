/**
 * Host — top-level imperative shell wiring all subsystems together.
 *
 * This is the IMPERATIVE SHELL. It holds the live state shared with the
 * subsystems (`HostRuntime`) apart from the resources boot acquires
 * (`HostResources`, one ownership cell each) and wires everything:
 * - Receives SharedInfra from the injected HostDeps (the entrypoint constructs
 *   it; this file only destructures and threads it)
 * - Creates the live state cells (HostState, ConcurrencyState, CircuitBreaker map)
 * - Wires sync loop → registry swap + circuit breaker force-reset
 * - Wires HTTP router → read current state
 * - Shuts down on `HostInstance.shutdown`: stop sync loop + Redis probe →
 *   draining state → await in-flight drain → close server → stopped (see
 *   `performShutdown`)
 *
 * It never touches the process: no process-wide listener, no exit. The binary
 * entrypoint (`main.ts`, `worker-main.ts`) boots it through `bootOwningProcess`
 * over `realProcessSignalPort`, which wires SIGTERM/SIGINT to `shutdown` and
 * exits, so a test or an embedder that boots a host keeps its own process.
 *
 * @satisfies FR-060 — Host MUST exit cleanly on SIGTERM after draining in-flight requests
 * @satisfies NFR-020 — Host MUST log startup/shutdown lifecycle events
 */

import { match } from "ts-pattern";
import { ok, err, runId as makeRunId, safeErrorMessage } from "@fuguejs/framework";
import type { Result, DagId, CapabilityHandle, GitSha } from "@fuguejs/framework";
import type { HostConfig } from "./domain/config.js";
import type { HostState } from "./domain/host-state.js";
import { booting, bootComplete, beginDrain, drainComplete, redisDied, redisRecovered } from "./domain/host-state.js";
import type { Registry } from "./domain/registry.js";
import { initConcurrency, reconcileDagLimits } from "./domain/concurrency.js";
import type { CircuitState } from "./domain/circuit-breaker.js";
import { initCircuit } from "./domain/circuit-breaker.js";
import type { GitPort } from "./ports.js";
import type { ModuleLoaderPort } from "./ports.js";
import type { SharedInfra } from "./ports.js";
import type { LogPort } from "./ports.js";

import type { RedisConnectivityPort } from "./ports.js";
import {
  composeHitlRunService,
  createDagExecutor,
  createRunContextFactory,
  type HitlWiringArgs,
} from "./adapters/run-composition.js";
import { composeRunAuthorityWiring, type RunAuthorityWiring } from "./adapters/run-authority-wiring.js";
import { createFetchGraphHttp } from "./adapters/fetch-graph-http.js";
import { epochMsOf } from "./domain/duration.js";
import { createRedisTokenStore } from "./adapters/token-store.js";
import { tenantId } from "./domain/tenant.js";
import type { TenantId } from "./domain/tenant.js";
import { formatHostError } from "./domain/host-error.js";
import type { HostError } from "./domain/host-error.js";
import { verifyTenantHeader, TENANT_HEADER_NAME } from "./domain/tenant-header.js";
import { createRealmJwtVerifier } from "./adapters/realm-jwt-verifier.js";
import type { RealmJwtDeps } from "./http/middleware/auth.js";
import type { AuthenticatedUser, Team } from "./domain/auth.js";
import { CAPABILITY_CATALOG, loadCapabilityCatalog, type CapabilityCatalogInvalid } from "./domain/capability-catalog.js";
import type { CapabilityCatalog, IdentityTransports, JwksTransport } from "./domain/run-authority-contract.js";
import { unbrokeredIdentityWarning, unwiredLegsWarning } from "./domain/authority-legs.js";
import { createFetchHttpPost } from "./adapters/fetch-http-post.js";
import { createRouter } from "./http/router.js";
import type { RouterDeps } from "./http/router.js";
import type { QueueBackend, WorkerHandle } from "@fuguejs/framework";
import { logWithoutThrowing } from "./hitl/diagnostic-logging.js";
import type { HitlRunService } from "./hitl/service.js";
import { createWebhookNotifier, fetchWebhookHttp } from "./hitl/adapters/webhook-notifier.js";
import type { HumanReviewNotifierPort } from "./hitl/ports.js";
import { createBotFrameworkNotifier } from "./hitl/adapters/bot/notifier.js";
import { createBotConnector } from "./hitl/adapters/bot/connector.js";
import { createBotTokenVerifier } from "./hitl/adapters/bot/verify.js";
import { createRedisConversationStore } from "./hitl/adapters/bot/conversation-store.js";
import type { ConversationStorePort } from "./hitl/adapters/bot/ports.js";
import { handleBotActivity } from "./hitl/adapters/bot/messages-handler.js";
import { describeRejectedApproverKey, parseApproverTeams } from "./hitl/identity.js";
import type { BotResponse } from "./hitl/adapters/bot/messages-handler.js";
import { startSyncLoop } from "./sync/sync-loop.js";
import type { SyncLoopHandle, SyncLogger, SyncConfig } from "./sync/sync-loop.js";
import { createSyncCallbacks } from "./sync/sync-callbacks.js";
import { executeStartup } from "./lifecycle/startup.js";
import { startRedisProbe } from "./lifecycle/redis-probe.js";
import type { RedisProbeHandle } from "./lifecycle/redis-probe.js";
import { owned } from "./lifecycle/owned.js";
import type { Owned } from "./lifecycle/owned.js";
import type { ConcurrencyState } from "./domain/concurrency.js";
import { topoSortHandles, connectAll, closeAll } from "./domain/capability-manager.js";

/** Preserve a boot failure and every subordinate cleanup failure in one HostError. */
const bootAbortWithCleanup = (
  primary: HostError,
  cleanupFailures: readonly unknown[],
): HostError => {
  if (cleanupFailures.length === 0) return primary;
  const diagnostics = cleanupFailures.map(safeErrorMessage);
  return {
    kind: "internal-invariant-violated",
    message:
      `${formatHostError(primary)}; boot-abort cleanup also failed: ` +
      diagnostics.join("; "),
    context: {
      primary: formatHostError(primary),
      cleanupFailures: diagnostics,
    },
  };
};

const capabilityCleanupErrors = (
  failures: readonly { readonly name: string; readonly error: string }[],
  context: string,
): readonly Error[] => failures.map((failure) =>
  new Error(`Capability '${failure.name}' failed to close during ${context}: ${failure.error}`));

// ── Constants ────────────────────────────────────────────────────────────────

/**
 * The UNSET-tenant fallback. When `createHost` is called WITHOUT a `tenant`
 * (the single-tenant entrypoint / main.ts, FR-035), every per-tenant key is
 * scoped under this one constant tenant, `default`, so all keys live
 * consistently under `fugue:default:`. A worker (T6) passes its resolved
 * `Tenant.id`, which then becomes `routedTenant` instead of this fallback.
 *
 * Built once through the canonical `tenantId` smart constructor (the SINGLE
 * `TenantId` source, `domain/tenant.ts`). `"default"` trivially satisfies
 * `TENANT_ID_REGEX` (`{1,64}`, no `:`/glob), so the Left branch is unreachable
 * — we throw on it as an internal invariant rather than widen the API with an
 * unsafe constructor just for this constant.
 */
const DEFAULT_TENANT_ID: TenantId = (() => {
  const r = tenantId("default");
  if (!r.ok) {
    throw new Error(
      `unreachable: the constant default tenant id failed validation: ${formatHostError(r.error)}`,
    );
  }
  return r.value;
})();

// ── Types ──────────────────────────────────────────────────────────────────

/**
 * External dependencies injected into the host — enables testing.
 */
export interface HostDeps {
  readonly config: HostConfig;
  readonly git: GitPort;
  readonly loader: ModuleLoaderPort;
  readonly redis: RedisConnectivityPort;
  readonly sharedInfra: SharedInfra;
  readonly logger: SyncLogger;
  /**
   * Queue backend for the durable HITL run engine (ADR-0060). Constructed by
   * the binary (BullMQ over Redis) and injected so the host stays testable with
   * an in-memory backend. HITL requires BOTH this queue backend AND a notifier
   * transport (TEAMS_WEBHOOK_URL or the Bot Framework BOT_APP_ID/BOT_APP_PASSWORD
   * pair); absent either, HITL is off and a `humanReview` DAG is refused with 501.
   */
  readonly queueBackend?: QueueBackend;
  /**
   * The identity subsystem's network edges (realm and Entra token endpoints,
   * Entra signing keys, Graph), the ONLY seam a test or embedder substitutes in
   * the run-authority wiring. UNSET uses the fetch transports
   * (`fetchIdentityTransports`). Everything above the transports is composed by
   * `composeRunAuthorityWiring` and cannot be replaced.
   */
  readonly identityTransports?: IdentityTransports;
  /**
   * A capability catalog arriving as data (AS-009, FR-005), parsed once at
   * boot by `loadCapabilityCatalog` exactly as the code catalog is. UNSET
   * boots with the code catalog `CAPABILITY_CATALOG`; a set value that does
   * not parse (an entry without an authority mode, a mode outside
   * `app | delegated`, or not a record at all, `null` included) refuses the
   * boot with `capability-catalog-invalid` naming every offending capability.
   * There is no fallback to the code catalog. The parsed catalog is the one
   * the capability gate classifies every requirement against.
   */
  readonly capabilityCatalog?: unknown;
  /** Called during graceful shutdown to clean up infrastructure (e.g., close Redis). */
  readonly onShutdown?: () => Promise<void>;
  /**
   * The tenant this host is bound to (T6, FR-007). When provided, every
   * per-tenant Redis key/ACL namespace (`fugue:<tenant>:*`) is scoped to THIS
   * tenant instead of the constant `default`. The worker entrypoint
   * (`worker-main.ts`) passes its resolved `Tenant.id`.
   *
   * OPTIONAL — UNSET preserves the legacy single-tenant `createHost` behaviour
   * (FR-035 extend-not-replace): keys live under `fugue:default:` exactly as
   * before. main.ts does not pass it.
   */
  readonly tenant?: TenantId;
  /**
   * HTTP listener bind mode (T6). DEFAULT (unset) = bind a TCP port
   * (`config.PORT`) — the legacy `createHost`/main.ts path, unchanged.
   *
   * `{ unix: path }` = bind a Unix-domain socket instead (the worker path,
   * FR-001/FR-007): the worker serves on its per-tenant socket and the
   * supervisor reverse-proxies inbound HTTP to it. After bind the socket is
   * chmod'd 0600 so only the supervisor + worker (same uid) can reach it.
   */
  readonly bind?: { readonly unix: string };
}

/**
 * Running host instance — exposes control handles for testing/shutdown.
 */
export interface HostInstance {
  readonly getState: () => HostState;
  readonly getConcurrency: () => ConcurrencyState;
  readonly getCircuitBreakers: () => ReadonlyMap<DagId, CircuitState>;
  readonly shutdown: () => Promise<void>;
  readonly triggerSync: () => Promise<void>;
  readonly server: { port: number; stop: () => void } | null;
}

/**
 * Stop a listener acquired before a later bind-finalization failure (notably
 * UDS chmod). The returned diagnostic is evidence that the listener may still
 * be live; logging is secondary and can never interrupt the remaining cleanup.
 */
export const stopBoundServerAfterBindFailure = (
  server: { readonly stop: () => void } | undefined,
  bindDescription: string,
  logger: Pick<SyncLogger, "error">,
): string | undefined => {
  if (server === undefined) return undefined;
  try {
    server.stop();
    return undefined;
  } catch (error) {
    const diagnostic = safeErrorMessage(error);
    // The returned HostError remains the authoritative cleanup diagnostic.
    logWithoutThrowing(logger, "error",
      "Failed to stop HTTP server after bind finalization failure — listener may still be live",
      { bind: bindDescription, error: diagnostic });
    return diagnostic;
  }
};

// ── Identity topology warnings and transports ─────────────────────────────

/**
 * Operability: a scope POLICY is configured but the host brokers nothing
 * (`REALM_JWT_ISSUER` unset), so the policy is silently inert — every
 * `requires` resolves against the static base context, unguarded by the
 * per-node gate the operator evidently intended. Surface it once.
 * Defensive `?? {}`: hand-built test configs may bypass the zod default.
 */
const warnInertScopePolicy = (config: HostConfig, logger: SyncLogger): void => {
  if (Object.keys(config.AGENT_CLIENT_SCOPES ?? {}).length > 0) {
    logger.warn(
      "AGENT_CLIENT_SCOPES is configured but REALM_JWT_ISSUER is unset — the host brokers no " +
        "capability, so the scope policy is inert (set REALM_JWT_ISSUER to broker capabilities)",
    );
  }
};

/**
 * Operability warning for a brokered host: an empty scope policy means every
 * mint fails closed (safe but surprising). Surface it once at boot so a
 * misconfigured realm policy is diagnosable from the logs rather than from a
 * wall of per-mint refusals.
 */
const warnEmptyScopePolicy = (config: HostConfig, logger: SyncLogger): void => {
  if (Object.keys(config.AGENT_CLIENT_SCOPES ?? {}).length === 0) {
    logger.warn(
      "capabilities are brokered with an empty scope policy — all mints will fail closed",
    );
  }
};

/**
 * The boot warnings of the wiring's identity topology, read from the wiring's
 * own `brokering` and `legs` (never re-planned here, IN-21). An unbrokered
 * host warns once naming every set ENTRA_* and DELEGATED_* key it ignores
 * (NFR-020) and once if a scope policy is inert; a brokered host warns once
 * naming the keys that would wire each dark leg (AD-3), and once if its scope
 * policy is empty.
 */
const warnIdentityTopology = (config: HostConfig, wiring: Pick<RunAuthorityWiring, "legs" | "brokering">, logger: SyncLogger): void => {
  if (wiring.brokering.kind === "unbrokered") {
    warnInertScopePolicy(config, logger);
    const ignoredIdentity = unbrokeredIdentityWarning(config);
    if (ignoredIdentity !== undefined) logger.warn(ignoredIdentity);
    return;
  }
  warnEmptyScopePolicy(config, logger);
  const unwiredWarning = unwiredLegsWarning(wiring.legs);
  if (unwiredWarning !== undefined) logger.warn(unwiredWarning);
};

/** A response body as JSON, or `undefined` when it is not JSON. */
const jsonBodyOf = (text: string): { readonly json: unknown } | undefined => {
  try {
    return { json: JSON.parse(text) };
  } catch {
    return undefined;
  }
};

/**
 * Entra's signing-key endpoint over `fetch`. Settles on a response whose body
 * is JSON, at any status (the key-set reader judges a non-200). Rejects on a
 * transport fault, the caller's abort, or a body that is not JSON: an HTML
 * captive-portal or proxy page, even under a 200, means the key endpoint was
 * not reached. Read as an empty key set it would refuse a valid token as a
 * bad signature, blaming the token; as a rejection it is answered as the
 * outage it is, and logged.
 */
const fetchJwksTransport =
  (logger: LogPort): JwksTransport =>
  async (url, init) => {
    const res = await fetch(url, {
      headers: { Accept: "application/json" },
      ...(init?.signal !== undefined ? { signal: init.signal } : {}),
    });
    const body = jsonBodyOf(await res.text());
    if (body === undefined) {
      logWithoutThrowing(logger, "error", "Entra signing-key response is not JSON — answering it as a key-endpoint outage", {
        url,
        status: res.status,
      });
      throw new Error(`Entra signing-key response from ${url} is not JSON (HTTP ${res.status})`);
    }
    return { status: res.status, json: body.json };
  };

/**
 * The production identity transports (`HostDeps.identityTransports` unset):
 * the token endpoints over the form-POST fetch transport, Entra's signing keys
 * and Graph over fetch. Each resolves on a settled HTTP response and rejects
 * on a transport fault, which the adapters map to `unreachable`; the signing-key
 * transport also rejects, logged on `logger`, on a response body that is not JSON.
 */
export const fetchIdentityTransports = (logger: LogPort): IdentityTransports => ({
  realmToken: createFetchHttpPost(),
  entraToken: createFetchHttpPost(),
  entraJwks: fetchJwksTransport(logger),
  graph: createFetchGraphHttp(),
});

// ── HITL notifier transport selection (ADR-0060) ──────────────────────────

/**
 * The boot-time HITL notifier transport selection (ADR-0060) — the pure
 * AUTHORITY seam. Exported so the selection logic (config → transport, Bot
 * precedence over webhook, the derived approval base URL, and the
 * `BOT_APP_ID`-without-password classification) is testable without booting a
 * full host — the sibling seam to `fetchIdentityTransports`.
 *
 * Precedence: the Bot Framework in-Teams transport requires the COMPLETE
 * `BOT_APP_ID` + `BOT_APP_PASSWORD` pair and wins when both transports are
 * configured; `TEAMS_WEBHOOK_URL` selects the link-out webhook transport
 * (with the explicit or `http://localhost:<PORT>`-defaulted approval base
 * URL) — a complete webhook therefore beats an INCOMPLETE bot pair, the
 * pre-extraction chain's order, preserved; a lone `BOT_APP_ID` (password
 * missing) classifies as disabled/bot-password-missing — the
 * lowest-precedence arm, surfaced only when no webhook is configured, which
 * is exactly when the shell emits its single boot warning; neither configures
 * no transport (HITL stays off).
 */
export type HitlNotifierSelection =
  | {
      readonly kind: "bot-framework";
      readonly appId: string;
      readonly appPassword: string;
      readonly tokenUrl?: string;
    }
  | {
      readonly kind: "webhook";
      readonly webhookUrl: string;
      /** Resolved approval base — explicit `HITL_APPROVAL_BASE_URL` or the
       * `http://localhost:<PORT>` default. */
      readonly approvalBaseUrl: string;
    }
  | {
      readonly kind: "disabled";
      readonly reason: "bot-password-missing" | "unconfigured";
    };

export const selectHitlNotifierTransport = (
  config: Pick<
    HostConfig,
    "BOT_APP_ID" | "BOT_APP_PASSWORD" | "BOT_TOKEN_URL" | "TEAMS_WEBHOOK_URL" | "HITL_APPROVAL_BASE_URL" | "PORT"
  >,
): HitlNotifierSelection => {
  if (config.BOT_APP_ID !== undefined && config.BOT_APP_PASSWORD !== undefined) {
    // Parse-don't-validate: lift the pair into ONE narrowed selection so the
    // shell never needs a non-null assertion on the bot credentials.
    return {
      kind: "bot-framework",
      appId: config.BOT_APP_ID,
      appPassword: config.BOT_APP_PASSWORD,
      ...(config.BOT_TOKEN_URL !== undefined ? { tokenUrl: config.BOT_TOKEN_URL } : {}),
    };
  }
  if (config.TEAMS_WEBHOOK_URL !== undefined) {
    return {
      kind: "webhook",
      webhookUrl: config.TEAMS_WEBHOOK_URL,
      approvalBaseUrl: config.HITL_APPROVAL_BASE_URL ?? `http://localhost:${config.PORT}`,
    };
  }
  if (config.BOT_APP_ID !== undefined) {
    return { kind: "disabled", reason: "bot-password-missing" };
  }
  return { kind: "disabled", reason: "unconfigured" };
};

// ── Host Factory ───────────────────────────────────────────────────────────

/** Stops the periodic HITL reconciliation sweep and awaits any in-flight one. */
export interface HitlReconciliationHandle {
  /** Stop scheduling further sweeps. Idempotent. */
  readonly stop: () => void;
  /** Resolve once the sweep currently in flight (if any) has finished. */
  readonly settle: () => Promise<void>;
}

type TeamsBotHandle = (input: { authHeader: string | undefined; activity: unknown }) => Promise<BotResponse>;

/** The durable run service + its queue worker + the reconciliation sweep. */
interface DurableRunEngine {
  readonly service: HitlRunService;
  readonly worker: WorkerHandle;
  readonly reconciliation: HitlReconciliationHandle;
}

/**
 * Everything the HITL durable run engine contributes to a booted host. A run
 * service exists only together with its running worker and reconciliation
 * sweep, so "service without worker" cannot be represented. The notifier and
 * conversation store are consumed while wiring and are not part of the result.
 */
export type HitlWiring =
  | { readonly kind: "disabled" }
  | {
      readonly kind: "enabled";
      readonly engine: DurableRunEngine;
      /** Only the Bot Framework transport has an inbound handler. */
      readonly teamsBotHandle: TeamsBotHandle | undefined;
    };

/** The notifier (and, for the Bot Framework transport, its conversation store) a selection yields. */
interface NotifierWiring {
  readonly notifier: HumanReviewNotifierPort | undefined;
  readonly conversations: ConversationStorePort | undefined;
}

/**
 * The host's HITL wiring inputs: the composition's (`HitlWiringArgs`), plus
 * the boot logger and the injected queue backend, absent when the embedder
 * wired none (HITL off). The composition itself takes the backend as a
 * required argument, so its absence is decided here, once.
 */
type HostHitlArgs = HitlWiringArgs & {
  readonly logger: LogPort;
  readonly queueBackend: QueueBackend | undefined;
};

/**
 * Build the notifier for the selected transport. Exhaustive over the selection
 * union: a fourth transport cannot be added without the compiler demanding its
 * wiring here.
 */
const buildHitlNotifier = (selection: HitlNotifierSelection, args: HostHitlArgs): NotifierWiring =>
  match(selection)
    .with({ kind: "bot-framework" }, (bot): NotifierWiring => {
      // SECURITY (FR-013 / SC-001): the HITL conversation store is bound to the
      // `routedTenant` so every `fugue:<tenant>:hitl:*` key is scoped under that
      // tenant's Redis ACL. `routedTenant` is the worker's resolved `Tenant.id`
      // when one is injected, falling back to the constant `default` only in the
      // single-tenant `createHost`/main.ts path where no tenant is passed (FR-035).
      const { sharedInfra } = args;
      const conversations = createRedisConversationStore(sharedInfra.redis, args.routedTenant, sharedInfra.logger);
      const connector = createBotConnector(
        {
          appId: bot.appId,
          appPassword: bot.appPassword,
          ...(bot.tokenUrl !== undefined ? { tokenUrl: bot.tokenUrl } : {}),
        },
        sharedInfra.logger,
      );
      return { notifier: createBotFrameworkNotifier({ connector, conversations }), conversations };
    })
    .with({ kind: "webhook" }, (webhook): NotifierWiring => ({
      notifier: createWebhookNotifier(
        { webhookUrl: webhook.webhookUrl, approvalBaseUrl: webhook.approvalBaseUrl },
        fetchWebhookHttp(),
      ),
      conversations: undefined,
    }))
    .with({ kind: "disabled", reason: "bot-password-missing" }, (): NotifierWiring => {
      args.logger.warn("BOT_APP_ID is set but BOT_APP_PASSWORD is not — Bot Framework transport disabled");
      return { notifier: undefined, conversations: undefined };
    })
    // Nothing configured at all is a silent, expected outcome — HITL is opt-in.
    .with({ kind: "disabled", reason: "unconfigured" }, (): NotifierWiring => ({
      notifier: undefined,
      conversations: undefined,
    }))
    .exhaustive();

/**
 * Durable queue delivery is a wakeup optimization, not the ownership source.
 * Reconcile once AFTER the worker exists (restart recovery), then periodically
 * for direct enqueue failures. Never overlap sweeps; one active-index walk is
 * sufficient because every wakeup is idempotent at processRun + lock seams.
 *
 * The sweep's in-flight promise is owned by the closure that creates it, so
 * teardown asks the returned handle to `stop()`/`settle()` rather than reaching
 * into its state.
 */
const startHitlReconciliation = async (
  service: HitlRunService,
  logger: LogPort,
  intervalMs: number,
): Promise<HitlReconciliationHandle> => {
  let inFlight: Promise<void> | undefined;
  const reconcileHitlRuns = (): Promise<void> => {
    if (inFlight !== undefined) return inFlight;
    inFlight = (async () => {
      try {
        const reconciled = await service.reconcileActiveRuns();
        if (!reconciled.ok) {
          logWithoutThrowing(logger, "error", "HITL active-run reconciliation failed", {
            error: reconciled.error.kind,
          });
        }
      } catch (error) {
        // Adapter contracts are no-throw, but lifecycle supervision must remain
        // total if a non-conforming dependency rejects unexpectedly.
        logWithoutThrowing(logger, "error", "HITL active-run reconciliation threw", {
          error: safeErrorMessage(error),
        });
      } finally {
        inFlight = undefined;
      }
    })();
    return inFlight;
  };
  await reconcileHitlRuns();
  const timer = setInterval(
    () => { void reconcileHitlRuns(); },
    intervalMs,
  );
  return {
    stop: () => { clearInterval(timer); },
    settle: async () => { await inFlight; },
  };
};

/** Compose the run service, start its queue worker, and start reconciling. */
const startDurableRunEngine = async (
  args: HostHitlArgs,
  queueBackend: QueueBackend,
  notifier: HumanReviewNotifierPort,
): Promise<DurableRunEngine> => {
  const { config, logger } = args;
  const { service, runQueue } = composeHitlRunService(args, queueBackend, notifier);
  const worker = runQueue.startWorker(service.processRun, { concurrency: config.HITL_WORKER_CONCURRENCY });
  const reconciliation = await startHitlReconciliation(service, logger, config.HITL_RECONCILE_INTERVAL_MS);
  return { service, worker, reconciliation };
};

/**
 * Connect the selected transport's inbound side and log which transport is live.
 * The in-Teams transport also needs its inbound endpoint: verify the Bot
 * Framework token, then dispatch button clicks to the run service.
 */
const connectInboundTransport = (
  selection: HitlNotifierSelection,
  args: HostHitlArgs,
  service: HitlRunService,
  conversations: ConversationStorePort | undefined,
): TeamsBotHandle | undefined => {
  const { config, sharedInfra, logger } = args;
  if (selection.kind === "bot-framework" && conversations !== undefined) {
    const verify = createBotTokenVerifier({ appId: selection.appId });
    // FR-041: the approver-team map is parsed once, here; a key that names no
    // approver (not an Entra object id, or a duplicate) is logged at boot.
    const approvers = parseApproverTeams(config.HITL_APPROVER_TEAMS);
    for (const rejected of approvers.rejected) logger.warn(describeRejectedApproverKey(rejected));
    logger.info("HITL durable run engine enabled (Bot Framework in-Teams transport)");
    return (input) =>
      handleBotActivity(
        {
          verify,
          hitl: service,
          conversations,
          // FR-041: authorize the Teams approver against the immutable owning
          // team persisted on the run, at parity with the HTTP path.
          approverTeams: approvers.approvers,
          // FR-041 (confidentiality routing): on `conversationUpdate` map the
          // Teams team `aadGroupId` to a fugue team so the captured reference is
          // stored per team and the notifier routes that team's cards to its own
          // channel. Unmapped → default reference only.
          teamChannels: config.HITL_TEAM_CHANNELS,
          logger: sharedInfra.logger,
        },
        input,
      );
  }
  if (selection.kind === "webhook") {
    // The webhook branch is the only other selection that reaches here: a
    // `disabled` selection never defines a notifier. Name the resolved approval
    // base in the boot log and flag the DERIVED `http://localhost:<PORT>` default,
    // whose card Review deep-link is unreachable outside the host machine.
    logger.info(
      `HITL durable run engine enabled (Teams webhook transport) — approval base ${selection.approvalBaseUrl}` +
        (config.HITL_APPROVAL_BASE_URL === undefined
          ? " (derived localhost default: HITL_APPROVAL_BASE_URL is unset — Review deep-links are unreachable outside the host machine)"
          : ""),
    );
  }
  return undefined;
};

/**
 * Wire the HITL durable run engine (ADR-0060).
 *
 * Enabled when a notifier transport is configured (Bot Framework cards, or the
 * webhook smoke-test) AND a queue backend is wired. HITL DAGs (those declaring
 * `humanReview`) run on this durable queue and park for human review; non-HITL
 * DAGs keep the synchronous inline path. Bot Framework (in-Teams buttons) takes
 * precedence over the webhook (link-out) when both are configured
 * (`selectHitlNotifierTransport`).
 *
 * `getHostState` is a thunk, not a value: the executor resolves DAGs through the
 * registry at RUN time, long after boot, and must see the current state.
 */
const wireHitlRunEngine = async (args: HostHitlArgs): Promise<HitlWiring> => {
  const { config, logger, queueBackend } = args;
  const selection = selectHitlNotifierTransport(config);
  const { notifier, conversations } = buildHitlNotifier(selection, args);

  if (notifier === undefined) return { kind: "disabled" };
  if (queueBackend === undefined) {
    logger.warn("A HITL notifier is configured but no queue backend was wired — HITL is disabled");
    return { kind: "disabled" };
  }

  const engine = await startDurableRunEngine(args, queueBackend, notifier);
  const teamsBotHandle = connectInboundTransport(selection, args, engine.service, conversations);
  return { kind: "enabled", engine, teamsBotHandle };
};

/** The router's view of HITL: the run service and the inbound Teams handler, when enabled. */
const routerHitlDeps = (hitl: HitlWiring): Pick<RouterDeps, "hitl" | "teamsBot"> =>
  match(hitl)
    .with({ kind: "enabled" }, (enabled) => ({ hitl: enabled.engine.service, teamsBot: enabled.teamsBotHandle }))
    .with({ kind: "disabled" }, () => ({ hitl: undefined, teamsBot: undefined }))
    .exhaustive();

// ── Host shell state ─────────────────────────────────────────────────────

/** A live, replaceable value shared between the host and the subsystems it wires. */
export interface Cell<T> {
  readonly get: () => T;
  readonly set: (value: T) => void;
}

const cell = <T>(initial: T): Cell<T> => {
  let current = initial;
  return { get: () => current, set: (value) => { current = value; } };
};

/**
 * The live state the host shares with the router, the sync loop, the Redis
 * probe and the drain: read and replaced while the host serves.
 */
export interface HostRuntime {
  readonly hostState: Cell<HostState>;
  readonly concurrency: Cell<ConcurrencyState>;
  readonly circuitBreakers: Map<DagId, CircuitState>;
}

/** The HTTP listener as the host exposes it. */
type BoundServer = { port: number; stop: () => void };

/**
 * Every resource boot acquires, one ownership cell each. Teardown and shutdown
 * reach a resource only by taking it, so each is released at most once.
 */
interface HostResources {
  readonly server: Owned<BoundServer>;
  readonly syncLoop: Owned<SyncLoopHandle>;
  readonly redisProbe: Owned<RedisProbeHandle>;
  /** The connected capability handles, in dependency order. */
  readonly capabilities: Owned<readonly CapabilityHandle[]>;
  /** The running HITL engine: its queue worker and reconciliation sweep, released together. */
  readonly hitl: Owned<DurableRunEngine>;
}

/** What boot holds before the HTTP server binds: all a pre-server teardown may release. */
type AcquiredBeforeServer = Pick<HostResources, "hitl" | "capabilities">;

/** A host's live state at boot: booting, the configured concurrency limits, no circuit breaker yet. */
export const createHostRuntime = (config: HostConfig): HostRuntime => ({
  hostState: cell(booting(Date.now())),
  concurrency: cell(initConcurrency(config.MAX_GLOBAL_CONCURRENCY, config.DEFAULT_DAG_CONCURRENCY)),
  circuitBreakers: new Map<DagId, CircuitState>(),
});

const createHostResources = (): HostResources => ({
  server: owned(),
  syncLoop: owned(),
  redisProbe: owned(),
  capabilities: owned(),
  hitl: owned(),
});

// ── Capability connection + readiness ────────────────────────────────────

/**
 * Connect External Capabilities (ADR-0051). Topologically sort handles so
 * dependencies connect first, then connect all. Failure here aborts boot — a
 * missing capability at runtime is worse than a clean boot failure.
 */
const connectCapabilities = async (deps: HostDeps): Promise<Result<readonly CapabilityHandle[], HostError>> => {
  const { sharedInfra, logger } = deps;
  const capHandles = sharedInfra.capabilities;
  if (capHandles.length === 0) return ok([]);

  const sortResult = topoSortHandles(capHandles);
  if (!sortResult.ok) {
    return sortResult as Result<never, HostError>;
  }
  const sortedHandles = sortResult.value;
  const connectResult = await connectAll(sortedHandles, logger);
  if (!connectResult.ok) {
    // Boot aborts — close the handles that already connected so a
    // crash-loop boot doesn't leak pools/sockets on every restart. Cleanup
    // failures remain subordinate to, but cannot disappear behind, the
    // authoritative connect failure.
    const prefixCleanup = await closeAll(connectResult.error.connected, logger);
    return err(bootAbortWithCleanup(connectResult.error.error, [
      ...capabilityCleanupErrors(
        connectResult.error.cleanupFailures,
        "failed capability connect",
      ),
      ...capabilityCleanupErrors(prefixCleanup, "failed capability connect"),
    ]));
  }
  logger.info(`${sortedHandles.length} external capabilities connected`);
  return ok(sortedHandles);
};

/** Transition to ready; a rejected transition aborts boot after closing the connected capabilities. */
const markHostReady = async (
  deps: HostDeps,
  runtime: HostRuntime,
  connected: readonly CapabilityHandle[],
  registry: Registry,
  sha: GitSha,
): Promise<Result<void, HostError>> => {
  const readyResult = bootComplete(runtime.hostState.get(), registry, sha, Date.now());
  if (!readyResult.ok) {
    // Capabilities already connected — close them before aborting boot so a
    // crash-loop boot doesn't leak pools/sockets (same guarantee as the
    // connect-failure path).
    const cleanupFailures = connected.length > 0
      ? await closeAll(connected, deps.logger)
      : [];
    const primary: HostError = {
      kind: "internal-invariant-violated",
      message: "Boot → ready transition failed",
      context: { from: readyResult.error.from, to: readyResult.error.to },
    };
    return err(bootAbortWithCleanup(
      primary,
      capabilityCleanupErrors(cleanupFailures, "failed ready transition"),
    ));
  }
  runtime.hostState.set(readyResult.value);
  return ok(undefined);
};

// ── Inbound identity + router wiring ─────────────────────────────────────

/**
 * Inbound user (OIDC) JWT path (FR-020/021/022/023, SC-005).
 * Wired LIVE as ONE inseparable group (verifier + iss/aud policy + run-auth
 * policy) exactly when the realm issuer is configured (`REALM_JWT_ISSUER`).
 * Grouping makes "verifier wired but user-run authorization undecided"
 * UNREPRESENTABLE — `RealmJwtDeps.authorizeUserRun` is REQUIRED (AD-5/FR-021),
 * so constructing the group forces the decision here.
 *
 * The authorization decision is STATELESS (FR-022): it tests the run's
 * DAG-owning team against the user's VERIFIED `teams` claim — no per-request
 * datastore lookup. A user whose `teams` does not include the DAG's team is
 * denied (SC-005), and that denial happens in `canAccessDag` BEFORE any
 * concurrency/slot acquisition in the run path (run-dag.ts).
 *
 * When `REALM_JWT_ISSUER` is unset the group is `undefined`: the JWT path is
 * disabled and a JWT-shaped token fails closed (no signature can be verified →
 * 401). The admin and opaque `fug_` team-token paths are untouched (FR-023).
 */
const buildRealmJwtDeps = (config: HostConfig): RealmJwtDeps | undefined =>
  config.REALM_JWT_ISSUER !== undefined
    ? {
        verify: createRealmJwtVerifier({
          issuer: config.REALM_JWT_ISSUER,
          // Fetch keys over the in-cluster route when given, while `expectedIss`
          // below still pins the public-route identity (split-horizon JWKS).
          ...(config.REALM_JWKS_URL !== undefined ? { jwksUri: config.REALM_JWKS_URL } : {}),
        }),
        expectedIss: config.REALM_JWT_ISSUER,
        expectedAud: config.REALM_JWT_AUDIENCE,
        // FR-021/FR-022: stateless team-membership check against the verified
        // token's `teams`. NOT defaultable to `() => true` (AD-5) — that would
        // be an allow-all grant consuming any team's concurrency/budget.
        authorizeUserRun: (user: AuthenticatedUser, dagTeam: Team): boolean =>
          user.teams.includes(dagTeam),
      }
    : undefined;

/**
 * Assemble the router dependencies: the host's one router composition.
 * Exported so a test that serves a host's routes over its own wiring and HITL
 * composition (the unbrokered acceptance host) crosses this production
 * assembly instead of a hand-written copy that could drift from it.
 *
 * SECURITY (FR-013 / US2 / SC-001): the token store is bound to the
 * `routedTenant` so every `fugue:<tenant>:tokens:*` / `fugue:<tenant>:teams:*`
 * key is scoped under that tenant's Redis ACL. `routedTenant` is the worker's
 * resolved `Tenant.id` when injected, falling back to the constant `default`
 * only in the single-tenant `createHost`/main.ts path (FR-035).
 *
 * The fugue-platform OIDC (`user`) inbound path is the grouped `realmJwt` dep
 * (JWKS verifier + iss/aud policy + the REQUIRED `authorizeUserRun` policy,
 * AD-5), built from the config: when `REALM_JWT_ISSUER` is unset it is absent
 * and the JWT path is disabled (fail-closed).
 */
export const buildRouterDeps = (
  deps: Pick<HostDeps, "config" | "sharedInfra" | "logger">,
  runtime: HostRuntime,
  getCapabilities: () => readonly CapabilityHandle[],
  run: {
    readonly wiring: Pick<RunAuthorityWiring, "admitRunAuthority" | "lifecycle" | "brokering">;
    readonly routedTenant: TenantId;
  },
  hitl: Pick<RouterDeps, "hitl" | "teamsBot">,
): RouterDeps => {
  const { config, sharedInfra, logger } = deps;
  const { wiring, routedTenant } = run;
  const realmJwt = buildRealmJwtDeps(config);
  const tokenStore = createRedisTokenStore(sharedInfra.redis, routedTenant, sharedInfra.logger);
  return {
    ...hitl,
    getHostState: runtime.hostState.get,
    getConcurrency: runtime.concurrency.get,
    setConcurrency: runtime.concurrency.set,
    circuit: {
      get: (id) => runtime.circuitBreakers.get(id) ?? initCircuit(Date.now()),
      set: (id, s) => { runtime.circuitBreakers.set(id, s); },
    },
    // One wiring per host: admission and the sync bracket the route runs
    // under are the same instance the HITL composition holds.
    admitRunAuthority: wiring.admitRunAuthority,
    runAuthority: wiring.lifecycle,
    createContext: createRunContextFactory(sharedInfra, routedTenant),
    executeDag: createDagExecutor(config),
    clock: Date.now,
    newRunId: () => makeRunId(crypto.randomUUID()),
    circuitConfig: {
      threshold: config.CIRCUIT_BREAKER_THRESHOLD,
      windowMs: config.CIRCUIT_BREAKER_WINDOW_MS,
      cooldownMs: config.CIRCUIT_BREAKER_COOLDOWN_MS,
    },
    adminToken: config.ADMIN_TOKEN,
    tokenStore,
    ...(realmJwt !== undefined ? { realmJwt } : {}),
    adminHandlerDeps: {
      tokenStore,
      clock: Date.now,
      generateRandomBytes: () => crypto.getRandomValues(new Uint8Array(32)),
    },
    // Read through a thunk, not by value: capabilities are connected before this
    // router is built, but teardown takes them. Capturing them by value would
    // freeze the diagnostic at the boot-time list.
    capabilityHealthDeps: { getHandles: getCapabilities },
    logger,
    // The manifest publishes from the boot values admission reads (IN-21).
    brokering: wiring.brokering,
    agentClientMap: config.AGENT_CLIENT_MAP,
  };
};

// ── Teardown (shared by boot abort and shutdown) ─────────────────────────

/** Records each teardown failure (logged, never thrown) so every later step still runs. */
interface TeardownRecorder {
  readonly failures: unknown[];
  readonly recordFailure: (message: string, error: unknown) => void;
  readonly attempt: (message: string, effect: () => unknown) => Promise<void>;
}

const createTeardownRecorder = (logger: LogPort): TeardownRecorder => {
  const failures: unknown[] = [];
  const recordFailure = (message: string, error: unknown): void => {
    const diagnostic = safeErrorMessage(error);
    failures.push(new Error(`${message}: ${diagnostic}`, { cause: error }));
    logWithoutThrowing(logger, "error", message, { error: diagnostic });
  };
  // Async counterpart of `ShutdownRecorder.attempt`: each teardown step
  // must record its own failure and let EVERY later resource still be
  // attempted, so no step may propagate. Hand-rolling the try/catch per step
  // is how one of them would eventually be written without the fence.
  const attempt = async (message: string, effect: () => unknown): Promise<void> => {
    try {
      await effect();
    } catch (error) {
      recordFailure(message, error);
    }
  };
  return { failures, recordFailure, attempt };
};

/**
 * Stop server-owned reconciliation, then close the HITL worker. The engine is
 * taken before either operation, so teardown remains idempotent even when a
 * non-conforming port throws. Every later resource is still attempted.
 */
const stopHitlEngine = async (
  hitl: Owned<DurableRunEngine>,
  rec: TeardownRecorder,
  context: string,
): Promise<void> => {
  const engine = hitl.take();
  if (engine === undefined) return;
  const { reconciliation, worker } = engine;
  await rec.attempt(
    `Failed to stop HITL reconciliation during ${context}`,
    () => reconciliation.stop(),
  );
  await rec.attempt(
    `Failed to settle HITL reconciliation during ${context}`,
    () => reconciliation.settle(),
  );
  await rec.attempt(`Failed to close HITL worker during ${context}`, () => worker.close());
};

const closeCapabilityHandles = async (
  capabilities: Owned<readonly CapabilityHandle[]>,
  logger: LogPort,
  rec: TeardownRecorder,
  context: string,
): Promise<void> => {
  const handles = capabilities.take() ?? [];
  if (handles.length === 0) return;
  try {
    const closeFailures = await closeAll(handles, logger);
    for (const failure of closeFailures) {
      rec.recordFailure(
        `Capability '${failure.name}' failed to close during ${context}`,
        new Error(failure.error),
      );
    }
  } catch (error) {
    rec.recordFailure(`Capability shutdown threw during ${context}`, error);
  }
};

/**
 * Tear down everything acquired after the HTTP server, in reverse acquisition
 * order: server-owned reconciliation → HITL worker → capabilities →
 * infrastructure (`deps.onShutdown`).
 *
 * ONE definition shared by the boot-abort path and `shutdown()`, so the two
 * cannot drift. It guarantees:
 *   - Guarded logging + `safeErrorMessage`. A broken logger, or a hostile
 *     thrown value whose `toString` throws, must never abort the remaining
 *     teardown — the resource leak that would cause is worse than the lost
 *     log line.
 *   - Every `closeAll` failure is surfaced per capability, so a capability
 *     that fails to close leaves a record of WHICH one.
 *
 * Stopping the server is deliberately NOT part of this: the two callers stop
 * it differently on purpose (`shutdown` fences `server.stop()` and continues;
 * the boot-abort path uses `stopBoundServerAfterBindFailure`, whose failure
 * string is folded into the returned error). Callers stop the server, then
 * call this.
 */
const teardownAfterServerStop = async (
  deps: HostDeps,
  resources: AcquiredBeforeServer,
  context: string,
): Promise<readonly unknown[]> => {
  const rec = createTeardownRecorder(deps.logger);
  await stopHitlEngine(resources.hitl, rec, context);
  await closeCapabilityHandles(resources.capabilities, deps.logger, rec, context);

  // Captured so the closure keeps the narrowing — a property access would
  // need a non-null assertion here, which the type rules rule out.
  const onShutdown = deps.onShutdown;
  if (onShutdown) {
    await rec.attempt(
      `Infrastructure cleanup failed during ${context} — resources may be leaked`,
      () => onShutdown(),
    );
  }
  return rec.failures;
};

// ── HTTP server ──────────────────────────────────────────────────────────

type FetchHandler = (req: Request) => Response | Promise<Response>;

/**
 * Worker-side tenant-header verification (defense-in-depth, FR-007).
 * The PRIMARY per-tenant boundary is the 0600 socket: a request arriving on
 * this worker's UDS is, by construction, for this worker's tenant. As a cheap
 * SECONDARY check, when the platform-internal `FUGUE_SUPERVISOR_HMAC_KEY` is set
 * AND this host is in UDS/worker mode, verify the supervisor-signed
 * `X-Fugue-Tenant` header against the routed tenant before dispatch and REJECT
 * every non-`ok` outcome (absent / malformed / tenant-mismatch / bad-signature)
 * fail-CLOSED. The supervisor is the sole signer (it strips any client value),
 * so a request reaching here without a valid header for THIS tenant did not
 * transit the supervisor and must not be served.
 *
 * When the key is UNSET we skip verification entirely and serve `app.fetch`
 * unchanged — preserving the legacy single-tenant/TCP path (FR-035). The
 * verification is also skipped on the TCP path even if a key is set, since the
 * signed-header contract only applies to the supervisor→worker UDS hop.
 */
const createFetchHandler = (
  app: { readonly fetch: FetchHandler },
  deps: HostDeps,
  routedTenant: TenantId,
): FetchHandler => {
  const hmacKey = deps.config.FUGUE_SUPERVISOR_HMAC_KEY;
  if (deps.bind?.unix === undefined || hmacKey === undefined) return app.fetch;
  return (req: Request): Response | Promise<Response> => {
    const outcome = verifyTenantHeader(hmacKey, routedTenant, req.headers.get(TENANT_HEADER_NAME) ?? undefined);
    if (outcome.kind !== "ok") {
      // 401 for absent/malformed (no usable principal proof); 403 for a
      // present-but-wrong principal (tenant-mismatch / bad-signature) —
      // the request authenticated as the wrong/forged tenant. Never name
      // another tenant; the worker only knows its own routed tenant.
      const status = outcome.kind === "absent" || outcome.kind === "malformed" ? 401 : 403;
      deps.logger.warn("[worker] rejected request — tenant-header verification failed (fail-closed)", {
        tenant: routedTenant,
        reason: outcome.kind,
      });
      return new Response(
        JSON.stringify({ error: "tenant principal verification failed", reason: outcome.kind }),
        { status, headers: { "Content-Type": "application/json" } },
      );
    }
    return app.fetch(req);
  };
};

/**
 * Bind the listener. Two bind modes (FR-001/FR-035 extend-not-replace):
 *   - DEFAULT (`unixPath` unset): bind a TCP port — the legacy main.ts path.
 *   - `unixPath`: bind a per-tenant Unix-domain socket (the worker, T6). It is
 *     NOT an inbound public listener; the supervisor reverse-proxies inbound
 *     HTTP to it. After bind the socket is chmod'd 0600 so only the supervisor
 *     + worker (same uid) can reach it (FR-007 socket isolation).
 */
const listen = (
  config: HostConfig,
  unixPath: string | undefined,
  fetchHandler: FetchHandler,
): { stop: () => void; port?: number } => {
  const maxRequestBodySize = 10 * 1024 * 1024; // 10MB — prevents request body DoS
  return unixPath !== undefined
    ? Bun.serve({ fetch: fetchHandler, unix: unixPath, maxRequestBodySize })
    : Bun.serve({ fetch: fetchHandler, port: config.PORT, maxRequestBodySize });
};

/**
 * Lock the socket down to the owning uid BEFORE announcing readiness. NOTE:
 * `Bun.serve` binds the socket as soon as it returns, so there is a brief
 * window between bind and this chmod where the path exists at the default
 * umask — the chmod closes it before readiness is announced, and the parent
 * `WORKER_UDS_DIR` perms + the HMAC `X-Fugue-Tenant` check (when configured)
 * backstop that window. A chmod failure is a fail-closed boot abort: an
 * un-restricted tenant socket is worse than a clean boot failure (FR-007).
 */
const restrictSocket = async (unixPath: string | undefined): Promise<void> => {
  if (unixPath === undefined) return;
  const { chmodSync } = await import("node:fs");
  chmodSync(unixPath, 0o600);
};

/**
 * Boot abort after a bind/chmod failure. Tear down everything already acquired
 * before returning the error, mirroring the happy-path shutdown ORDER
 * (server → HITL worker → capabilities).
 * CRITICAL (FR-007): `Bun.serve` binds the socket as soon as it returns, so a
 * chmod failure AFTER a successful bind reaches here with the server LISTENING at
 * the default umask. Stop it (and the already-started HITL worker) explicitly —
 * depending only on the OPTIONAL `onShutdown` would otherwise leave a
 * mis-permissioned tenant socket listening, worse than a clean boot failure.
 */
const abortBootAfterBindFailure = async (
  deps: HostDeps,
  resources: AcquiredBeforeServer,
  bunServer: { readonly stop: () => void } | undefined,
  bindDesc: string,
  cause: unknown,
): Promise<Result<never, HostError>> => {
  const unixPath = deps.bind?.unix;
  const serverStopFailure = stopBoundServerAfterBindFailure(bunServer, bindDesc, deps.logger);
  const teardownFailures = await teardownAfterServerStop(
    deps,
    resources,
    "boot abort after server bind failure",
  );
  const primary: HostError = {
    kind: "internal-invariant-violated",
    message: `Failed to bind HTTP server on ${bindDesc}: ${safeErrorMessage(cause)}`,
    context: unixPath !== undefined ? { unix: unixPath } : { port: deps.config.PORT },
  };
  return err(bootAbortWithCleanup(primary, [
    ...(serverStopFailure === undefined
      ? []
      : [new Error(
          `Failed to stop the bound server; listener may still be live: ${serverStopFailure}`,
        )]),
    ...teardownFailures,
  ]));
};

/**
 * Make the security posture observable at boot: whether the worker-side
 * tenant-header check is enforcing (key set + UDS mode) or relying on socket
 * isolation alone (FR-007 defense-in-depth).
 */
const logHeaderVerificationPosture = (deps: HostDeps, routedTenant: TenantId): void => {
  if (deps.bind?.unix === undefined) return;
  deps.logger.info(
    deps.config.FUGUE_SUPERVISOR_HMAC_KEY !== undefined
      ? "Worker tenant-header verification ACTIVE (fail-closed) — supervisor-signed X-Fugue-Tenant required and bound to this tenant"
      : "Worker tenant-header verification INACTIVE (no FUGUE_SUPERVISOR_HMAC_KEY) — relying on 0600 socket isolation alone",
    { tenant: routedTenant },
  );
};

/**
 * Bind the listener and lock it down. A failure tears down the resources
 * already acquired (HITL engine, capabilities) before returning the error.
 */
const bindHttpServer = async (
  deps: HostDeps,
  resources: AcquiredBeforeServer,
  app: { readonly fetch: FetchHandler },
  routedTenant: TenantId,
): Promise<Result<BoundServer, HostError>> => {
  const { config, logger } = deps;
  const unixPath = deps.bind?.unix;
  const bindDesc = unixPath !== undefined ? `unix socket ${unixPath}` : `port ${config.PORT}`;
  const fetchHandler = createFetchHandler(app, deps, routedTenant);

  // `| undefined` is type-honest: `Bun.serve` may throw before assigning (a bind
  // failure), and the catch below must be able to ask "did we bind?".
  let bunServer: { stop: () => void; port?: number } | undefined;
  try {
    bunServer = listen(config, unixPath, fetchHandler);
    await restrictSocket(unixPath);
  } catch (e) {
    return abortBootAfterBindFailure(deps, resources, bunServer, bindDesc, e);
  }
  // The catch above returns on any bind/chmod failure, so reaching here means the
  // server is bound and `bunServer` is assigned.
  const listening = bunServer;
  // A UDS server has no TCP port; report 0 so the handle stays well-typed
  // without claiming a port the worker is not listening on.
  const port = listening?.port ?? (unixPath !== undefined ? 0 : config.PORT);
  logger.info(`HTTP server listening on ${bindDesc}`);
  logHeaderVerificationPosture(deps, routedTenant);
  return ok({ port, stop: () => listening?.stop() });
};

// ── Sync loop + Redis liveness probe ─────────────────────────────────────

const startHostSyncLoop = (
  deps: HostDeps,
  runtime: HostRuntime,
  syncConfig: SyncConfig,
  sha: GitSha,
): SyncLoopHandle => {
  const syncCallbacks = createSyncCallbacks({
    getState: runtime.hostState.get,
    setState: runtime.hostState.set,
    getCircuitBreakers: () => runtime.circuitBreakers,
    getConcurrency: runtime.concurrency.get,
    setConcurrency: runtime.concurrency.set,
    logger: deps.logger,
    clock: Date.now,
  });

  return startSyncLoop(
    deps.git,
    deps.loader,
    syncConfig,
    deps.logger,
    syncCallbacks.onStarted,
    syncCallbacks.onComplete,
    syncCallbacks.onNoChange,
    syncCallbacks.onError,
    sha,
  );
};

/**
 * Redis Liveness Probe. Drives the redis-disconnected degraded state after boot.
 * Transitions are attempted on every tick and applied only when valid (redisDied
 * is valid from ready/syncing; redisRecovered only from degraded:redis-disconnected),
 * so the edge-vs-level distinction is handled by the pure state machine, not here.
 */
const startHostRedisProbe = (deps: HostDeps, runtime: HostRuntime): RedisProbeHandle => {
  const { logger } = deps;
  const { hostState } = runtime;
  return startRedisProbe(
    deps.redis,
    deps.config.REDIS_PROBE_INTERVAL_MS,
    {
      onDead: () => {
        const current = hostState.get();
        const result = redisDied(current, Date.now());
        if (result.ok) {
          hostState.set(result.value);
          logger.warn("Redis liveness probe failed — host degraded (redis-disconnected)");
        } else if (current.phase !== "degraded") {
          // Already-degraded is the expected no-op; any other rejection is a real
          // state-machine surprise worth surfacing (mirrors the sync-callbacks pattern).
          logger.warn("redisDied transition unexpectedly rejected", {
            currentPhase: current.phase,
            error: result.error.message,
          });
        }
      },
      onAlive: () => {
        const current = hostState.get();
        if (current.phase === "degraded" && current.reason === "redis-disconnected") {
          const result = redisRecovered(current);
          if (result.ok) {
            hostState.set(result.value);
            logger.info("Redis recovered — host returned to ready");
          } else {
            logger.warn("redisRecovered transition unexpectedly rejected", {
              currentPhase: current.phase,
              error: result.error.message,
            });
          }
        }
      },
    },
    logger,
  );
};

// ── Shutdown ─────────────────────────────────────────────────────────────

/** Records each shutdown failure so the host still completes every step. */
interface ShutdownRecorder {
  readonly failures: unknown[];
  readonly recordFailure: (operation: string, error: unknown) => void;
  readonly attempt: (operation: string, effect: () => void) => void;
}

const createShutdownRecorder = (logger: LogPort): ShutdownRecorder => {
  const failures: unknown[] = [];
  const recordFailure = (operation: string, error: unknown): void => {
    failures.push(new Error(`Shutdown step failed: ${operation}`, { cause: error }));
    logWithoutThrowing(logger, "error", `Shutdown step failed: ${operation}`, {
      error: safeErrorMessage(error),
    });
  };
  const attempt = (operation: string, effect: () => void): void => {
    try {
      effect();
    } catch (error) {
      recordFailure(operation, error);
    }
  };
  return { failures, recordFailure, attempt };
};

/** Stop the sync loop and the Redis liveness probe (each taken before it is stopped). */
const stopBackgroundLoops = (
  resources: Pick<HostResources, "syncLoop" | "redisProbe">,
  rec: ShutdownRecorder,
): void => {
  const syncLoop = resources.syncLoop.take();
  if (syncLoop !== undefined) {
    rec.attempt("stop sync loop", () => syncLoop.stop());
  }

  const redisProbe = resources.redisProbe.take();
  if (redisProbe !== undefined) {
    rec.attempt("stop Redis liveness probe", () => redisProbe.stop());
  }
};

/** Begin draining and wait (bounded by `DRAIN_TIMEOUT_MS`) for in-flight requests to finish. */
const drainInflightRequests = async (
  deps: HostDeps,
  runtime: HostRuntime,
  rec: ShutdownRecorder,
): Promise<void> => {
  const inflight = (): number => runtime.concurrency.get().global.current;
  const drainResult = beginDrain(runtime.hostState.get(), inflight(), Date.now());
  if (drainResult.ok) {
    runtime.hostState.set(drainResult.value);
  } else {
    const transitionError = new Error(drainResult.error.message);
    rec.recordFailure("transition host to draining", transitionError);
  }

  const drainDeadline = Date.now() + deps.config.DRAIN_TIMEOUT_MS;
  while (inflight() > 0 && Date.now() < drainDeadline) {
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  if (inflight() > 0) {
    rec.attempt("log drain timeout", () =>
      deps.logger.warn(`Drain timeout — ${inflight()} requests still in-flight`));
  }
};

/** Land the stopped transition, report, and throw if any step failed. */
const completeShutdown = (deps: HostDeps, runtime: HostRuntime, rec: ShutdownRecorder): void => {
  const { logger } = deps;
  const stoppedResult = drainComplete(runtime.hostState.get());
  if (stoppedResult.ok) {
    runtime.hostState.set(stoppedResult.value);
  } else {
    rec.recordFailure("transition host to stopped", new Error(stoppedResult.error.message));
  }

  if (rec.failures.length === 0) {
    rec.attempt("log host stopped", () => logger.info("Host stopped"));
  } else {
    logWithoutThrowing(logger, "warn", `Host stopped with ${rec.failures.length} shutdown failure(s)`, {});
  }
  if (rec.failures.length > 0) {
    throw new AggregateError(rec.failures, "Host shutdown completed with failures");
  }
};

const performShutdown = async (deps: HostDeps, runtime: HostRuntime, resources: HostResources): Promise<void> => {
  const rec = createShutdownRecorder(deps.logger);

  rec.attempt("log shutdown start", () =>
    deps.logger.info("Shutdown initiated — draining in-flight requests..."));
  stopBackgroundLoops(resources, rec);
  await drainInflightRequests(deps, runtime, rec);

  const server = resources.server.take();
  if (server !== undefined) {
    rec.attempt("stop HTTP server", () => server.stop());
  }

  rec.failures.push(...await teardownAfterServerStop(deps, resources, "shutdown"));
  completeShutdown(deps, runtime, rec);
};

/** The idempotent shutdown: every caller shares ONE in-flight shutdown. */
const createShutdown = (
  deps: HostDeps,
  runtime: HostRuntime,
  resources: HostResources,
): (() => Promise<void>) => {
  let shutdownPromise: Promise<void> | undefined;
  return () => {
    shutdownPromise ??= performShutdown(deps, runtime, resources);
    return shutdownPromise;
  };
};

// ── Host factory ─────────────────────────────────────────────────────────

/**
 * The boot capability catalog, parsed once (AS-009, FR-005): the data catalog
 * the embedder hands, else the code catalog `CAPABILITY_CATALOG` through the
 * same parser. A refusal names every offending capability. `undefined` alone
 * selects the code catalog: a `null` data catalog is refused, never replaced.
 */
export const bootCapabilityCatalog = (
  deps: Pick<HostDeps, "capabilityCatalog">,
): Result<CapabilityCatalog, CapabilityCatalogInvalid> =>
  loadCapabilityCatalog(deps.capabilityCatalog === undefined ? CAPABILITY_CATALOG : deps.capabilityCatalog);

/**
 * The host's one run-authority wiring (AS-013, AS-033, FR-019), in boot order:
 * the capability catalog, then `composeRunAuthorityWiring` over it, the shared
 * Redis, the routed tenant and the identity transports (`HostDeps.identityTransports`,
 * else `fetchIdentityTransports`). The first refusal is the boot's: a catalog
 * refusal as itself, every identity fault as `identity-config-invalid`. The
 * wiring plans the legs and builds the one `BrokeringNow` (IN-21); the host
 * reads both from it, plans nothing itself, and warns once about the composed
 * topology (`warnIdentityTopology`).
 */
const bootRunAuthorityWiring = (deps: HostDeps, routedTenant: TenantId): Result<RunAuthorityWiring, HostError> => {
  const catalog = bootCapabilityCatalog(deps);
  if (!catalog.ok) return catalog;
  const { config, sharedInfra } = deps;
  const wiring = composeRunAuthorityWiring({
    config,
    catalog: catalog.value,
    redis: sharedInfra.redis,
    routedTenant,
    transports: deps.identityTransports ?? fetchIdentityTransports(deps.logger),
    logger: sharedInfra.logger,
    tracer: sharedInfra.tracer,
    // Identity audit records are structured lines on the host's log channel.
    audit: sharedInfra.logger,
    now: () => epochMsOf(Date.now()),
  });
  if (!wiring.ok) return err({ kind: "identity-config-invalid", faults: wiring.error });
  warnIdentityTopology(config, wiring.value, deps.logger);
  return wiring;
};

/**
 * Fold per-DAG concurrency limits from the loaded registry into the limiter (FR-051).
 * Without this, every DAG would silently collapse to DEFAULT_DAG_CONCURRENCY.
 */
const foldRegistryConcurrency = (concurrency: Cell<ConcurrencyState>, registry: Registry): void => {
  concurrency.set(reconcileDagLimits(
    concurrency.get(),
    Array.from(registry.dags.values(), (d) => ({ dagId: d.id, max: d.config.maxConcurrency })),
  ));
};

const logHostBooted = (boundPort: number, registry: Registry, logger: SyncLogger): void => {
  logger.info("Host fully booted and ready to serve requests", {
    // The bound handle's port (0 in UDS/worker mode); a UDS listener's own port
    // is `undefined` and would log a misleading absent port on the boot line.
    port: boundPort,
    dagCount: registry.dags.size,
  });
};

const hostInstanceOf = (
  runtime: HostRuntime,
  resources: HostResources,
  shutdown: () => Promise<void>,
): HostInstance => ({
  getState: runtime.hostState.get,
  getConcurrency: runtime.concurrency.get,
  getCircuitBreakers: () => runtime.circuitBreakers,
  shutdown,
  triggerSync: async () => {
    const syncLoop = resources.syncLoop.peek();
    if (syncLoop !== undefined) {
      await syncLoop.triggerSync();
    }
  },
  get server() { return resources.server.peek() ?? null; },
});

/**
 * Create and boot the Fugue host.
 *
 * This is the imperative shell — it constructs mutable state, wires subsystems,
 * and manages lifecycle, in a fixed order: startup → capability catalog → run-authority wiring →
 * capabilities → ready → HITL → router → HTTP server → sync loop → Redis probe.
 * Signal handling is the entrypoint's (`bootOwningProcess`), not the host's.
 * A capability catalog or identity topology refusal stops the boot before any
 * capability connects, any route is built or any socket is bound. The one
 * wiring feeds both the router (admission and the sync bracket) and the HITL
 * composition, so a HITL run's start-time custody is visible to its resumed executor.
 */
export const createHost = async (deps: HostDeps): Promise<Result<HostInstance, HostError>> => {
  const { config, git, loader, redis, sharedInfra, logger } = deps;

  // The per-tenant Redis key/ACL namespace: a worker passes its resolved `Tenant.id`; the
  // legacy single-tenant entrypoint (and main.ts) omit it for the `default` namespace (FR-035).
  const routedTenant: TenantId = deps.tenant ?? DEFAULT_TENANT_ID;
  const runtime = createHostRuntime(config);
  const resources = createHostResources();

  const startupResult = await executeStartup({ config, redis, git, loader, logger });
  if (!startupResult.ok) return startupResult as Result<never, HostError>;
  const { registry, sha, syncConfig } = startupResult.value;

  const wiring = bootRunAuthorityWiring(deps, routedTenant);
  if (!wiring.ok) return wiring;

  const connected = await connectCapabilities(deps);
  if (!connected.ok) return connected;
  const ready = await markHostReady(deps, runtime, connected.value, registry, sha);
  if (!ready.ok) return ready;
  resources.capabilities.set(connected.value);

  foldRegistryConcurrency(runtime.concurrency, registry);

  const hitl = await wireHitlRunEngine({
    config,
    sharedInfra,
    routedTenant,
    logger,
    runAuthority: wiring.value,
    queueBackend: deps.queueBackend,
    getHostState: runtime.hostState.get,
  });
  if (hitl.kind === "enabled") resources.hitl.set(hitl.engine);

  const getCapabilities = (): readonly CapabilityHandle[] => resources.capabilities.peek() ?? [];
  const app = createRouter(
    buildRouterDeps(deps, runtime, getCapabilities, { wiring: wiring.value, routedTenant }, routerHitlDeps(hitl)),
  );
  const bound = await bindHttpServer(deps, resources, app, routedTenant);
  if (!bound.ok) return bound;
  resources.server.set(bound.value);

  resources.syncLoop.set(startHostSyncLoop(deps, runtime, syncConfig, sha));
  resources.redisProbe.set(startHostRedisProbe(deps, runtime));

  const shutdown = createShutdown(deps, runtime, resources);
  logHostBooted(bound.value.port, registry, logger);
  return ok(hostInstanceOf(runtime, resources, shutdown));
};
