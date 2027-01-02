/**
 * Host: the shell wiring every subsystem. It keeps the live state shared with
 * subsystems (`HostRuntime`) apart from the resources boot acquires
 * (`HostResources`, one ownership cell each).
 *
 * It never touches the process; the binaries boot it through `bootOwningProcess`,
 * so a test or embedder keeps its own process.
 *
 * @satisfies FR-060 — Host MUST exit cleanly on SIGTERM after draining in-flight requests
 * @satisfies NFR-020 — Host MUST log startup/shutdown lifecycle events
 */

import { match } from "ts-pattern";
import { ok, err, runId as makeRunId, safeErrorMessage } from "@fuguejs/framework";
import type { Result, DagId, CapabilityHandle, GitSha } from "@fuguejs/framework";
import { tokenDigestPostureOf, type HostConfig } from "./domain/config.js";
import type { HostState } from "./domain/host-state.js";
import { booting, bootComplete, beginDrain, drainComplete, redisDied, redisRecovered } from "./domain/host-state.js";
import type { Registry } from "./domain/registry.js";
import { initConcurrency, reconcileDagLimits } from "./domain/concurrency.js";
import type { CircuitState } from "./domain/circuit-breaker.js";
import { initCircuit } from "./domain/circuit-breaker.js";
import type { CircuitPort } from "./domain/circuit-guard.js";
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
import { fetchIdentityTransports } from "./adapters/fetch-identity-transports.js";
import { epochMsOf } from "./domain/duration.js";
import type { EpochMs } from "./domain/primitives.js";
import { removeDeadSocket } from "./adapters/dead-socket.js";
import { createRedisTokenStore, reportTokenStoreAtBoot, tokenStoreRedisOf } from "./adapters/token-store.js";
import { readBootstrapFile, resolveBootstrapText } from "./adapters/bootstrap-text.js";
import { parseTeamTokensBootstrap } from "./domain/team-token-seed.js";
import { seedTeamTokensIntoStore } from "./adapters/team-token-bootstrap.js";
import { tenantId } from "./domain/tenant.js";
import type { TenantId } from "./domain/tenant.js";
import { formatHostError } from "./domain/host-error.js";
import type { HostError } from "./domain/host-error.js";
import { verifyTenantHeader, TENANT_HEADER_NAME } from "./domain/tenant-header.js";
import { createRealmJwtVerifier } from "./adapters/realm-jwt-verifier.js";
import type { RealmJwtDeps } from "./http/middleware/auth.js";
import type { AuthenticatedUser, Team } from "./domain/auth.js";
import {
  CAPABILITY_CATALOG,
  delegatedOverridesOf,
  loadCapabilityCatalog,
  type AuthorityOverridesSource,
  type CapabilityCatalogInvalid,
} from "./domain/capability-catalog.js";
import type { CapabilityCatalog, IdentityTransports } from "./domain/run-authority-contract.js";
import { unbrokeredIdentityWarning, undelegatedOverridesWarning, unwiredLegsWarning } from "./domain/authority-legs.js";
import { createRouter } from "./http/router.js";
import { configuredReviewPage, reviewPageSettingsOf } from "./http/review-page.js";
import type { RouterDeps } from "./http/router.js";
import { tcpListenerOf } from "./domain/tcp-listener.js";
import type { QueueBackend } from "@fuguejs/framework";
import { createAuditChannel } from "./audit-channel.js";
import type { AuditChannel } from "./audit-channel.js";
import { logWithoutThrowing } from "./diagnostic-logging.js";
import type { HitlRunService } from "./hitl/service.js";
import { createWebhookNotifier, fetchWebhookHttp } from "./hitl/adapters/webhook-notifier.js";
import type { ApproverSource } from "./domain/approver-source.js";
import type { FindTeamsApprover, HumanReviewNotifierPort } from "./hitl/ports.js";
import { createBotFrameworkNotifier } from "./hitl/adapters/bot/notifier.js";
import { createBotConnector } from "./hitl/adapters/bot/connector.js";
import { checkBotCredential, describeUnusableCertificate } from "./hitl/adapters/bot/bot-credential.js";
import { createBotTokenVerifier } from "./hitl/adapters/bot/verify.js";
import { createRedisConversationStore } from "./hitl/adapters/bot/conversation-store.js";
import type { ConversationStorePort } from "./hitl/adapters/bot/ports.js";
import type { RunWorker } from "./hitl/adapters/run-queue.js";
import { createRedisReviewCardStore } from "./hitl/adapters/bot/review-card-store.js";
import { runRetentionSecOf } from "./hitl/review-window.js";
import { createReviewCards } from "./hitl/adapters/bot/review-cards.js";
import type { ReviewCards } from "./hitl/adapters/bot/review-cards.js";
import { handleBotActivity } from "./hitl/adapters/bot/messages-handler.js";
import { createApiNotifier } from "./hitl/adapters/api-notifier.js";
import { createTelegramApi } from "./hitl/adapters/telegram/api.js";
import { createTelegramNotifier } from "./hitl/adapters/telegram/notifier.js";
import { startTelegramPoller } from "./hitl/adapters/telegram/poller.js";
import type { TelegramPoller } from "./hitl/adapters/telegram/poller.js";
import type { PressStorePort, TelegramApi } from "./hitl/adapters/telegram/ports.js";
import { createPressHandler } from "./hitl/adapters/telegram/press-handler.js";
import { createTelegramReviewMessages } from "./hitl/adapters/telegram/review-messages.js";
import type { TelegramReviewMessages } from "./hitl/adapters/telegram/review-messages.js";
import { createRedisPollLease, createRedisPostedReviewStore, createRedisPressStore } from "./hitl/adapters/telegram/stores.js";
import type { TelegramSettings } from "./domain/telegram-settings.js";
import { selectHitlNotifierTransport } from "./hitl/notifier-transport.js";
import type { HitlNotifierSelection } from "./hitl/notifier-transport.js";
import { createGroupApprovers } from "./hitl/adapters/bot/group-approvers.js";
import { describeRejectedApproverKey, listedApprovers, parseApproverTeams } from "./hitl/identity.js";
import type { BotResponse } from "./hitl/adapters/bot/messages-handler.js";
import { startSyncLoop } from "./sync/sync-loop.js";
import type { SyncLoopHandle, SyncLogger, SyncConfig } from "./sync/sync-loop.js";
import { createSyncCallbacks } from "./sync/sync-callbacks.js";
import { executeStartup } from "./lifecycle/startup.js";
import { startRedisProbe } from "./lifecycle/redis-probe.js";
import { settleBeforeDeadline } from "./domain/settle-before-deadline.js";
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

/**
 * The routed tenant when `createHost` gets none (single-tenant, FR-035): keys
 * live under `fugue:default:`. Built through `tenantId`; the Left is unreachable.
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

export interface HostDeps {
  readonly config: HostConfig;
  readonly git: GitPort;
  readonly loader: ModuleLoaderPort;
  readonly redis: RedisConnectivityPort;
  readonly sharedInfra: SharedInfra;
  readonly logger: SyncLogger;
  /**
   * Where audit records go. It must throw when it cannot write one: that is what
   * is counted and shown on `/health` (ADR-0129). Unset → `sharedInfra.logger`.
   */
  readonly auditLogger?: LogPort;
  /**
   * For the durable HITL engine (ADR-0060). HITL needs this and a notifier
   * transport; absent either, a `humanReview` DAG is refused with 501.
   */
  readonly queueBackend?: QueueBackend | undefined;
  /**
   * The identity subsystem's network edges: the only substitutable seam in the
   * run-authority wiring. Unset → `fetchIdentityTransports`.
   */
  readonly identityTransports?: IdentityTransports;
  /**
   * A catalog as data (AS-009, FR-005), parsed like the code catalog. Unset →
   * `CAPABILITY_CATALOG`; a set value that does not parse (`null` included)
   * refuses boot, never falling back. CAPABILITY_AUTHORITY applies over it
   * (ADR-0108).
   */
  readonly capabilityCatalog?: unknown;
  /** Infrastructure cleanup on shutdown (e.g. close Redis). */
  readonly onShutdown?: () => Promise<void>;
  /** The worker's tenant (FR-007), scoping `fugue:<tenant>:*`. Unset → `default` (FR-035). */
  readonly tenant?: TenantId;
  /** Unset → TCP `config.PORT`, on `config.BIND_ADDRESS` when set and on every interface when not. `{ unix }` → the worker's 0600 socket (FR-001/FR-007). */
  readonly bind?: { readonly unix: string };
}

export interface HostInstance {
  readonly getState: () => HostState;
  readonly getConcurrency: () => ConcurrencyState;
  readonly getCircuitBreakers: () => ReadonlyMap<DagId, CircuitState>;
  readonly shutdown: () => Promise<void>;
  readonly triggerSync: () => Promise<void>;
  readonly server: { port: number; stop: () => void } | null;
}

/**
 * Stop a listener after a later bind-finalization failure (UDS chmod). A returned
 * diagnostic means the listener may still be live.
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
    logWithoutThrowing(logger, "error",
      "Failed to stop HTTP server after bind finalization failure — listener may still be live",
      { bind: bindDescription, error: diagnostic });
    return diagnostic;
  }
};

/** `?? {}`: hand-built test configs may bypass the zod default. */
const warnInertScopePolicy = (config: HostConfig, logger: SyncLogger): void => {
  if (Object.keys(config.AGENT_CLIENT_SCOPES ?? {}).length > 0) {
    logger.warn(
      "AGENT_CLIENT_SCOPES is configured but REALM_JWT_ISSUER is unset — the host brokers no " +
        "capability, so the scope policy is inert (set REALM_JWT_ISSUER to broker capabilities)",
    );
  }
};

const warnEmptyScopePolicy = (config: HostConfig, logger: SyncLogger): void => {
  if (Object.keys(config.AGENT_CLIENT_SCOPES ?? {}).length === 0) {
    logger.warn(
      "capabilities are brokered with an empty scope policy — all mints will fail closed",
    );
  }
};

/**
 * Read from the wiring's own `brokering` and `legs`, never re-planned (IN-21):
 * ignored identity keys (NFR-020), dark legs (AD-3), capabilities marked delegated
 * on a host that does not delegate (ADR-0133), an inert or empty scope policy.
 */
const warnIdentityTopology = (config: HostConfig, wiring: Pick<RunAuthorityWiring, "legs" | "brokering">, logger: SyncLogger): void => {
  const { brokering, legs } = wiring;
  if (brokering.kind === "unbrokered") {
    warnInertScopePolicy(config, logger);
    const ignoredIdentity = unbrokeredIdentityWarning(config);
    if (ignoredIdentity !== undefined) logger.warn(ignoredIdentity);
    return;
  }
  warnEmptyScopePolicy(config, logger);
  const unwiredWarning = unwiredLegsWarning(legs);
  if (unwiredWarning !== undefined) logger.warn(unwiredWarning);
  const undelegatedWarning = undelegatedOverridesWarning(brokering.entra, delegatedOverridesOf(config.CAPABILITY_AUTHORITY, brokering.catalog));
  if (undelegatedWarning !== undefined) logger.warn(undelegatedWarning);
};

/** Refuses the boot when the certificate's file is unusable, rather than the first review card. */
export const checkBotCertificate = (selection: HitlNotifierSelection, nowMs: number, logger: LogPort): Result<void, HostError> => {
  if (selection.kind !== "bot-framework") return ok(undefined);
  const checked = checkBotCredential(selection.credential, nowMs, logger);
  return checked.ok ? checked : err({ kind: "config-invalid", message: `BOT_APP_CERTIFICATE_PATH: ${describeUnusableCertificate(checked.error)}` });
};

export interface HitlReconciliationHandle {
  /** Idempotent. */
  readonly stop: () => void;
  /** Resolves once the in-flight sweep, if any, finishes; rejects when it takes over `SWEEP_SETTLE_MS`. */
  readonly settle: () => Promise<void>;
}

type TeamsBotHandle = (input: { authHeader: string | undefined; activity: unknown }) => Promise<BotResponse>;

interface DurableRunEngine {
  readonly service: HitlRunService;
  readonly worker: RunWorker;
  readonly reconciliation: HitlReconciliationHandle;
  /** Only the Telegram transport receives its button presses itself. */
  readonly poller: TelegramPoller | undefined;
}

/** A run service exists only with its running worker and sweep. */
export type HitlWiring =
  | { readonly kind: "disabled" }
  | {
      readonly kind: "enabled";
      readonly engine: DurableRunEngine;
      /** Only the Bot Framework transport has an inbound handler. */
      readonly teamsBotHandle: TeamsBotHandle | undefined;
    };

/** How a decision made at the review itself comes back; each kind holds what it shares with its notifier. */
type InboundWiring =
  | { readonly kind: "webhook"; readonly approvalBaseUrl: string }
  | { readonly kind: "api" }
  | { readonly kind: "bot"; readonly selection: BotSelection; readonly conversations: ConversationStorePort; readonly cards: ReviewCards }
  | ({ readonly kind: "telegram" } & TelegramWiring);

type BotSelection = Extract<HitlNotifierSelection, { readonly kind: "bot-framework" }>;

type NotifierWiring = { readonly kind: "disabled" } | { readonly kind: "wired"; readonly notifier: HumanReviewNotifierPort; readonly inbound: InboundWiring };

interface TelegramWiring {
  readonly api: TelegramApi;
  readonly presses: PressStorePort;
  readonly messages: TelegramReviewMessages;
  readonly settings: TelegramSettings;
}

const wireTelegram = (settings: TelegramSettings, args: Pick<HostHitlArgs, "config" | "sharedInfra" | "routedTenant">): TelegramWiring => {
  const { redis, logger } = args.sharedInfra;
  const kept = { ttlSec: runRetentionSecOf(args.config.HITL_RUN_TTL_SEC) };
  const api = createTelegramApi({ token: settings.token });
  const presses = createRedisPressStore(redis, args.routedTenant, kept);
  const store = createRedisPostedReviewStore(redis, args.routedTenant, kept);
  return { api, presses, messages: createTelegramReviewMessages({ api, store, logger }), settings };
};

/** The composition requires a queue backend, so its absence is decided here, once. */
type HostHitlArgs = HitlWiringArgs & {
  readonly logger: LogPort;
  readonly queueBackend: QueueBackend | undefined;
};

/** Exported for its tests: every page and transport dependency is optional, so the compiler cannot see one dropped. */
export const buildHitlNotifier = (
  selection: HitlNotifierSelection,
  args: Pick<HostHitlArgs, "config" | "sharedInfra" | "routedTenant" | "logger">,
): NotifierWiring => {
  const reviewPage = reviewPageSettingsOf(args.config)?.link;
  return match(selection)
    .with({ kind: "bot-framework" }, (bot): NotifierWiring => {
      // Bound to `routedTenant`, so every HITL key falls under its ACL (FR-013 / SC-001).
      const { sharedInfra } = args;
      const conversations = createRedisConversationStore(sharedInfra.redis, args.routedTenant, sharedInfra.logger);
      const connector = createBotConnector(
        {
          appId: bot.appId,
          credential: bot.credential,
          ...(bot.tokenUrl !== undefined ? { tokenUrl: bot.tokenUrl } : {}),
        },
        sharedInfra.logger,
      );
      const cards = createReviewCards({
        store: createRedisReviewCardStore(sharedInfra.redis, args.routedTenant, { ttlSec: runRetentionSecOf(args.config.HITL_RUN_TTL_SEC) }),
        messages: connector,
        logger: sharedInfra.logger,
      });
      return {
        kind: "wired",
        notifier: createBotFrameworkNotifier({ connector, conversations, cards, reviewPage }),
        inbound: { kind: "bot", selection: bot, conversations, cards },
      };
    })
    .with({ kind: "webhook" }, (webhook): NotifierWiring => ({
      kind: "wired",
      notifier: createWebhookNotifier(
        { webhookUrl: webhook.webhookUrl, team: webhook.team, approvalBaseUrl: webhook.approvalBaseUrl, reviewPage },
        fetchWebhookHttp(),
      ),
      inbound: { kind: "webhook", approvalBaseUrl: webhook.approvalBaseUrl },
    }))
    .with({ kind: "api" }, (): NotifierWiring => ({ kind: "wired", notifier: createApiNotifier(args.sharedInfra.logger), inbound: { kind: "api" } }))
    .with({ kind: "telegram" }, ({ settings }): NotifierWiring => {
      const telegram = wireTelegram(settings, args);
      return {
        kind: "wired",
        notifier: createTelegramNotifier({ ...telegram, chats: settings.chats, reviewPage }),
        inbound: { kind: "telegram", ...telegram },
      };
    })
    .with({ kind: "disabled", reason: "bot-credential-missing" }, (): NotifierWiring => {
      args.logger.warn("BOT_APP_ID is set without exactly one of BOT_APP_CERTIFICATE_PATH and BOT_APP_PASSWORD — Bot Framework transport disabled");
      return { kind: "disabled" };
    })
    .with({ kind: "disabled", reason: "webhook-team-missing" }, (): NotifierWiring => {
      args.logger.warn("TEAMS_WEBHOOK_TEAM is required with TEAMS_WEBHOOK_URL — Teams webhook transport disabled");
      return { kind: "disabled" };
    })
    // Silent: HITL is opt-in.
    .with({ kind: "disabled", reason: "unconfigured" }, (): NotifierWiring => ({ kind: "disabled" }))
    .exhaustive();
};

/**
 * How long shutdown waits for a sweep. Giving up is safe: a sweep only wakes
 * runs, and the next host's first sweep wakes them again.
 */
const SWEEP_SETTLE_MS = 5_000;

/**
 * Queue delivery is only a wakeup, not the ownership source: reconcile once after
 * the worker exists (restart recovery), then periodically for failed enqueues.
 * Sweeps never overlap; every wakeup is idempotent at processRun.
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
        // Contracts are no-throw, but supervision stays total if one rejects.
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
    settle: async () => {
      if (inFlight === undefined) return;
      const sweep = await settleBeforeDeadline(inFlight, SWEEP_SETTLE_MS, () => {});
      if (sweep.kind === "timed-out") throw new Error(`the sweep did not finish within ${SWEEP_SETTLE_MS} ms`);
    },
  };
};

const startDurableRunEngine = async (
  args: HostHitlArgs,
  queueBackend: QueueBackend,
  notifier: HumanReviewNotifierPort,
): Promise<Omit<DurableRunEngine, "poller">> => {
  const { config, logger } = args;
  const { service, runQueue } = composeHitlRunService(args, queueBackend, notifier);
  const worker = runQueue.startWorker(service.processRun, { concurrency: config.HITL_WORKER_CONCURRENCY });
  const reconciliation = await startHitlReconciliation(service, logger, config.HITL_RECONCILE_INTERVAL_MS);
  return { service, worker, reconciliation };
};

/** Who approves in Teams, from the one source the config names; an unusable key of the list is logged at boot. */
export const approversOf = (
  signIn: Extract<HitlNotifierSelection, { readonly kind: "bot-framework" }>,
  source: ApproverSource,
  logger: LogPort,
): FindTeamsApprover => {
  if (source.kind === "groups") return createGroupApprovers(source, signIn, logger);
  const { approvers, rejected } = parseApproverTeams(source.teams);
  for (const key of rejected) logger.warn(describeRejectedApproverKey(key));
  return listedApprovers(approvers);
};

/** Log the live transport; the in-Teams one also gets its inbound endpoint. */
const connectBot = (
  { selection, conversations, cards }: Extract<InboundWiring, { readonly kind: "bot" }>,
  { config, sharedInfra, logger }: HostHitlArgs,
  hitl: HitlRunService,
): TeamsBotHandle => {
  const verify = createBotTokenVerifier({ appId: selection.appId });
  const findApprover = approversOf(selection, config.approvers, logger);
  logger.info("HITL durable run engine enabled (Bot Framework in-Teams transport)");
  return (input) =>
    handleBotActivity(
      {
        verify,
        hitl,
        conversations,
        cards,
        // FR-041: authorized against the run's persisted owning team, as over HTTP.
        findApprover,
        // FR-041: routes each team's cards to its own channel.
        teamChannels: config.HITL_TEAM_CHANNELS,
        logger: sharedInfra.logger,
      },
      input,
    );
};

const announceWebhook = (approvalBaseUrl: string, { config, logger }: HostHitlArgs): void =>
  logger.info(
    `HITL durable run engine enabled (Teams webhook transport) — approval base ${approvalBaseUrl}` +
      (config.HITL_APPROVAL_BASE_URL === undefined
        ? " (this host's own port: HITL_APPROVAL_BASE_URL is unset — Review deep-links work only for people who can reach that address)"
        : ""),
  );

/** Started once the engine runs, so a press never finds it missing. */
const startPolling = (telegram: TelegramWiring, args: HostHitlArgs, service: HitlRunService): TelegramPoller => {
  const { redis, logger } = args.sharedInfra;
  const { api, presses, messages, settings } = telegram;
  args.logger.info("HITL durable run engine enabled (Telegram transport, long polling)");
  return startTelegramPoller({
    api,
    lease: createRedisPollLease(redis, args.routedTenant),
    handle: createPressHandler({ api, presses, messages, hitl: service, approvers: settings.approvers, logger }),
    logger,
  });
};

/** What takes the decisions made at the review itself: the bot's endpoint, the Telegram poller, or neither. */
type Inbound = { readonly teamsBotHandle?: TeamsBotHandle; readonly poller?: TelegramPoller };

const connectInbound = (
  inbound: InboundWiring,
  args: HostHitlArgs,
  service: HitlRunService,
): Inbound =>
  match(inbound)
    .returnType<Inbound>()
    .with({ kind: "bot" }, (bot) => ({ teamsBotHandle: connectBot(bot, args, service) }))
    .with({ kind: "telegram" }, (telegram) => ({ poller: startPolling(telegram, args, service) }))
    .with({ kind: "api" }, () => {
      args.logger.info("HITL durable run engine enabled (no transport: another app shows the reviews it reads at GET /reviews)");
      return {};
    })
    .with({ kind: "webhook" }, ({ approvalBaseUrl }) => {
      announceWebhook(approvalBaseUrl, args);
      return {};
    })
    .exhaustive();

/**
 * The HITL durable run engine (ADR-0060): enabled with a notifier transport and
 * a queue backend. `humanReview` DAGs run on it and park; others stay inline.
 */
const wireHitlRunEngine = async (args: HostHitlArgs): Promise<HitlWiring> => {
  const { config, logger, queueBackend } = args;
  const wired = buildHitlNotifier(selectHitlNotifierTransport(config), args);

  if (wired.kind === "disabled") return wired;
  if (queueBackend === undefined) {
    logger.warn("A HITL notifier is configured but no queue backend was wired — HITL is disabled");
    return { kind: "disabled" };
  }

  const started = await startDurableRunEngine(args, queueBackend, wired.notifier);
  const { teamsBotHandle, poller } = connectInbound(wired.inbound, args, started.service);
  return { kind: "enabled", engine: { ...started, poller }, teamsBotHandle };
};

const routerHitlDeps = (hitl: HitlWiring): Pick<RouterDeps, "hitl" | "teamsBot"> =>
  match(hitl)
    .with({ kind: "enabled" }, (enabled) => ({ hitl: enabled.engine.service, teamsBot: enabled.teamsBotHandle }))
    .with({ kind: "disabled" }, () => ({ hitl: undefined, teamsBot: undefined }))
    .exhaustive();

export interface Cell<T> {
  readonly get: () => T;
  readonly set: (value: T) => void;
}

const cell = <T>(initial: T): Cell<T> => {
  let current = initial;
  return { get: () => current, set: (value) => { current = value; } };
};

export interface HostRuntime {
  readonly hostState: Cell<HostState>;
  readonly concurrency: Cell<ConcurrencyState>;
  readonly circuitBreakers: Map<DagId, CircuitState>;
  /** The one channel every audit record of this host goes to, so one count covers them all. */
  readonly audit: AuditChannel;
}

type BoundServer = { port: number; stop: () => void };

/** Teardown reaches a resource only by taking it, so each is released at most once. */
interface HostResources {
  readonly server: Owned<BoundServer>;
  readonly syncLoop: Owned<SyncLoopHandle>;
  readonly redisProbe: Owned<RedisProbeHandle>;
  /** In dependency order. */
  readonly capabilities: Owned<readonly CapabilityHandle[]>;
  readonly hitl: Owned<DurableRunEngine>;
}

type AcquiredBeforeServer = Pick<HostResources, "hitl" | "capabilities">;

export const createHostRuntime = (config: HostConfig, auditLogger: LogPort): HostRuntime => ({
  hostState: cell(booting(Date.now())),
  concurrency: cell(initConcurrency(config.MAX_GLOBAL_CONCURRENCY, config.DEFAULT_DAG_CONCURRENCY)),
  circuitBreakers: new Map<DagId, CircuitState>(),
  audit: createAuditChannel(auditLogger),
});

const createHostResources = (): HostResources => ({
  server: owned(),
  syncLoop: owned(),
  redisProbe: owned(),
  capabilities: owned(),
  hitl: owned(),
});

/**
 * Dependencies connect first (ADR-0051). A failure aborts boot: a missing
 * capability at runtime is worse than a clean boot failure.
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
    // Close what connected so a crash-loop boot does not leak pools/sockets.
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

const markHostReady = async (
  deps: HostDeps,
  runtime: HostRuntime,
  connected: readonly CapabilityHandle[],
  registry: Registry,
  sha: GitSha,
): Promise<Result<void, HostError>> => {
  const readyResult = bootComplete(runtime.hostState.get(), registry, sha, Date.now());
  if (!readyResult.ok) {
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

/**
 * The user JWT path (FR-020..023, SC-005), wired as one group so a verifier
 * without a run-authorization decision is unrepresentable (AD-5). Authorization
 * is stateless (FR-022): the DAG's team against the verified `teams` claim.
 * Without `REALM_JWT_ISSUER` a JWT-shaped token fails closed (401).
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
        // Never defaultable to `() => true` (AD-5): an allow-all grant.
        authorizeUserRun: (user: AuthenticatedUser, dagTeam: Team): boolean =>
          user.teams.includes(dagTeam),
      }
    : undefined;

const circuitPortOf = (runtime: HostRuntime): CircuitPort => ({
  get: (id) => runtime.circuitBreakers.get(id) ?? initCircuit(Date.now()),
  set: (id, s) => { runtime.circuitBreakers.set(id, s); },
});

/**
 * The host's one router composition, exported so the acceptance host crosses it
 * rather than a drifting copy. The token store is bound to `routedTenant`, so
 * its keys fall under that tenant's ACL (FR-013 / US2 / SC-001).
 */
export const buildRouterDeps = (
  deps: Pick<HostDeps, "config" | "sharedInfra" | "logger">,
  runtime: HostRuntime,
  getCapabilities: () => readonly CapabilityHandle[],
  run: {
    readonly wiring: Pick<RunAuthorityWiring, "admitRunAuthority" | "lifecycle" | "brokering">;
    readonly routedTenant: TenantId;
  },
  hitl: Pick<RouterDeps, "hitl" | "teamsBot" | "reviewPage">,
): RouterDeps => {
  const { config, sharedInfra, logger } = deps;
  const { wiring, routedTenant } = run;
  const realmJwt = buildRealmJwtDeps(config);
  const tokenStore = routedTokenStore(deps, routedTenant);
  return {
    ...hitl,
    getHostState: runtime.hostState.get,
    failedAuditWrites: runtime.audit.failedWrites,
    getConcurrency: runtime.concurrency.get,
    setConcurrency: runtime.concurrency.set,
    circuit: circuitPortOf(runtime),
    // The same wiring instance the HITL composition holds.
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
    // A thunk: teardown takes the capabilities after the router is built.
    capabilityHealthDeps: { getHandles: getCapabilities },
    logger,
    // The manifest publishes from the boot values admission reads (IN-21).
    brokering: wiring.brokering,
    agentClientMap: config.AGENT_CLIENT_MAP,
  };
};

/** One `DRAIN_TIMEOUT_MS`, shared by the open requests and the running slices. */
const drainDeadlineOf = (deps: Pick<HostDeps, "config">): EpochMs => epochMsOf(Date.now() + deps.config.DRAIN_TIMEOUT_MS);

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
 * The engine is taken first, so teardown stays idempotent even if a port throws.
 * A slice still running at `drainDeadline` is asked to hand its run over.
 */
const stopHitlEngine = async (
  hitl: Owned<DurableRunEngine>,
  rec: TeardownRecorder,
  context: string,
  drainDeadline: EpochMs,
): Promise<void> => {
  const engine = hitl.take();
  if (engine === undefined) return;
  const { reconciliation, worker, poller } = engine;
  // First, so another host can take over the presses while this one drains.
  await rec.attempt(`Failed to stop Telegram polling during ${context}`, () => poller?.stop());
  await rec.attempt(
    `Failed to stop HITL reconciliation during ${context}`,
    () => reconciliation.stop(),
  );
  await rec.attempt(
    `Failed to settle HITL reconciliation during ${context}`,
    () => reconciliation.settle(),
  );
  await rec.attempt(`Failed to close HITL worker during ${context}`, () =>
    worker.close(Math.max(0, drainDeadline - Date.now())));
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
 * Reverse acquisition order: HITL engine → capabilities → `onShutdown`. Shared
 * by boot abort and shutdown so they cannot drift. No failure, not even a broken
 * logger, aborts the remaining teardown. Callers stop the server first, each in
 * its own way. `drainDeadline` bounds the wait for running slices.
 */
const teardownAfterServerStop = async (
  deps: HostDeps,
  resources: AcquiredBeforeServer,
  context: string,
  drainDeadline: EpochMs,
): Promise<readonly unknown[]> => {
  const rec = createTeardownRecorder(deps.logger);
  await stopHitlEngine(resources.hitl, rec, context, drainDeadline);
  await closeCapabilityHandles(resources.capabilities, deps.logger, rec, context);

  // Captured so the closure keeps the narrowing.
  const onShutdown = deps.onShutdown;
  if (onShutdown) {
    await rec.attempt(
      `Infrastructure cleanup failed during ${context} — resources may be leaked`,
      () => onShutdown(),
    );
  }
  return rec.failures;
};

type FetchHandler = (req: Request) => Response | Promise<Response>;

/**
 * Worker-side tenant-header check (FR-007), secondary to the 0600 socket. With
 * an HMAC key in UDS mode, every non-`ok` outcome is rejected: the supervisor is
 * the sole signer, so a request without a valid header did not transit it.
 * Skipped without a key or on TCP (FR-035).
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
      // 401: no usable proof. 403: a wrong or forged principal.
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

const listen = (
  config: HostConfig,
  unixPath: string | undefined,
  fetchHandler: FetchHandler,
): { stop: () => void; port?: number | undefined } => {
  const maxRequestBodySize = 10 * 1024 * 1024; // 10MB — prevents request body DoS
  return unixPath !== undefined
    ? Bun.serve({ fetch: fetchHandler, unix: unixPath, maxRequestBodySize })
    : Bun.serve({ fetch: fetchHandler, ...tcpListenerOf(config).options, maxRequestBodySize });
};

/**
 * Before readiness is announced. Between bind and chmod the socket has the
 * default umask; the parent dir perms and the HMAC header check backstop that
 * window. A chmod failure aborts boot (FR-007).
 */
const restrictSocket = async (unixPath: string | undefined): Promise<void> => {
  if (unixPath === undefined) return;
  const { chmodSync } = await import("node:fs");
  chmodSync(unixPath, 0o600);
};

/**
 * A chmod failure arrives with the server already listening at the default umask
 * (FR-007), so it is stopped explicitly before the usual teardown.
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
    drainDeadlineOf(deps),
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

const logHeaderVerificationPosture = (deps: HostDeps, routedTenant: TenantId): void => {
  if (deps.bind?.unix === undefined) return;
  deps.logger.info(
    deps.config.FUGUE_SUPERVISOR_HMAC_KEY !== undefined
      ? "Worker tenant-header verification ACTIVE (fail-closed) — supervisor-signed X-Fugue-Tenant required and bound to this tenant"
      : "Worker tenant-header verification INACTIVE (no FUGUE_SUPERVISOR_HMAC_KEY) — relying on 0600 socket isolation alone",
    { tenant: routedTenant },
  );
};

/** The one construction the router and the boot report share (ADR-0113). */
const routedTokenStore = (deps: Pick<HostDeps, "config" | "sharedInfra">, routedTenant: TenantId) =>
  createRedisTokenStore(tokenStoreRedisOf(deps.sharedInfra.redis), routedTenant, tokenDigestPostureOf(deps.config), deps.sharedInfra.logger);

/** An unkeyed store warns on a worker (shared Redis) and informs on a single-tenant host. */
const logTokenStorePosture = async (deps: HostDeps, routedTenant: TenantId): Promise<void> => {
  await reportTokenStoreAtBoot(routedTokenStore(deps, routedTenant), deps.logger, deps.bind?.unix === undefined ? "info" : "warn");
};

/** A path that stays taken is refused by the bind that follows. */
const clearSocketPath = async (unixPath: string, logger: LogPort): Promise<void> =>
  match(await removeDeadSocket(unixPath))
    .with({ kind: "nothing-dead" }, () => undefined)
    .with({ kind: "removed" }, () =>
      logger.warn("Removed the socket file of a process that did not shut down", { unix: unixPath }))
    .with({ kind: "unknown" }, ({ reason }) =>
      logger.warn("Could not tell whether a process listens on the socket, so its file stays", { unix: unixPath, reason }))
    .exhaustive();

const bindHttpServer = async (
  deps: HostDeps,
  resources: AcquiredBeforeServer,
  app: { readonly fetch: FetchHandler },
  routedTenant: TenantId,
): Promise<Result<BoundServer, HostError>> => {
  const { config, logger } = deps;
  const unixPath = deps.bind?.unix;
  const bindDesc = unixPath !== undefined ? `unix socket ${unixPath}` : tcpListenerOf(config).describe();
  const fetchHandler = createFetchHandler(app, deps, routedTenant);

  // `Bun.serve` may throw before assigning; the catch must ask "did we bind?".
  let bunServer: ReturnType<typeof listen> | undefined;
  try {
    if (unixPath !== undefined) await clearSocketPath(unixPath, logger);
    bunServer = listen(config, unixPath, fetchHandler);
    await restrictSocket(unixPath);
  } catch (e) {
    return abortBootAfterBindFailure(deps, resources, bunServer, bindDesc, e);
  }
  const listening = bunServer;
  // A UDS server has no port; report 0.
  const port = listening?.port ?? (unixPath !== undefined ? 0 : config.PORT);
  logger.info(`HTTP server listening on ${bindDesc}`);
  logHeaderVerificationPosture(deps, routedTenant);
  await logTokenStorePosture(deps, routedTenant);
  return ok({ port, stop: () => listening?.stop() });
};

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

/** Transitions are attempted every tick; the pure state machine decides edge vs level. */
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
          // Already degraded is the expected no-op.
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

const drainInflightRequests = async (
  deps: HostDeps,
  runtime: HostRuntime,
  rec: ShutdownRecorder,
  drainDeadline: EpochMs,
): Promise<void> => {
  const inflight = (): number => runtime.concurrency.get().global.current;
  const drainResult = beginDrain(runtime.hostState.get(), inflight(), Date.now());
  if (drainResult.ok) {
    runtime.hostState.set(drainResult.value);
  } else {
    const transitionError = new Error(drainResult.error.message);
    rec.recordFailure("transition host to draining", transitionError);
  }

  while (inflight() > 0 && Date.now() < drainDeadline) {
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  if (inflight() > 0) {
    rec.attempt("log drain timeout", () =>
      deps.logger.warn(`Drain timeout — ${inflight()} requests still in-flight`));
  }
};

/** Throws if any step failed. */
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
  const drainDeadline = drainDeadlineOf(deps);
  stopBackgroundLoops(resources, rec);
  // Alongside the requests, so a stopping host starts no more runs only to hand them over.
  const engineTeardown = createTeardownRecorder(deps.logger);
  await Promise.all([
    drainInflightRequests(deps, runtime, rec, drainDeadline),
    stopHitlEngine(resources.hitl, engineTeardown, "shutdown", drainDeadline),
  ]);
  rec.failures.push(...engineTeardown.failures);

  const server = resources.server.take();
  if (server !== undefined) {
    rec.attempt("stop HTTP server", () => server.stop());
  }

  rec.failures.push(...await teardownAfterServerStop(deps, resources, "shutdown", drainDeadline));
  completeShutdown(deps, runtime, rec);
};

/** Every caller shares one in-flight shutdown. */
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

/** See `HostDeps.capabilityCatalog`. Only `undefined` selects the code catalog. */
export const bootCapabilityCatalog = (
  deps: Pick<HostDeps, "capabilityCatalog">,
  overrides?: AuthorityOverridesSource,
): Result<CapabilityCatalog, CapabilityCatalogInvalid> =>
  loadCapabilityCatalog(deps.capabilityCatalog === undefined ? CAPABILITY_CATALOG : deps.capabilityCatalog, overrides);

/**
 * The host's one run-authority wiring (AS-013, AS-033, FR-019). The first refusal
 * is the boot's; identity faults become `identity-config-invalid`. The wiring
 * plans the legs (IN-21); the host plans nothing.
 */
const bootRunAuthorityWiring = (deps: HostDeps, routedTenant: TenantId, audit: LogPort): Result<RunAuthorityWiring, HostError> => {
  const catalog = bootCapabilityCatalog(deps, deps.config.CAPABILITY_AUTHORITY);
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
    audit,
    now: () => epochMsOf(Date.now()),
  });
  if (!wiring.ok) return err({ kind: "identity-config-invalid", faults: wiring.error });
  warnIdentityTopology(config, wiring.value, deps.logger);
  return wiring;
};

/** Without this every DAG would collapse to DEFAULT_DAG_CONCURRENCY (FR-051). */
const foldRegistryConcurrency = (concurrency: Cell<ConcurrencyState>, registry: Registry): void => {
  concurrency.set(reconcileDagLimits(
    concurrency.get(),
    Array.from(registry.dags.values(), (d) => ({ dagId: d.id, max: d.config.maxConcurrency })),
  ));
};

const logHostBooted = (boundPort: number, registry: Registry, logger: SyncLogger): void => {
  logger.info("Host fully booted and ready to serve requests", {
    // 0 in UDS mode, rather than the listener's own `undefined`.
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

/** What human review reads from outside the config: the bot's certificate and the review page. */
const bootReviewSettings = async (config: HostConfig, logger: LogPort): ReturnType<typeof configuredReviewPage> => {
  const certificate = checkBotCertificate(selectHitlNotifierTransport(config), Date.now(), logger);
  return certificate.ok ? configuredReviewPage(config) : certificate;
};

/**
 * Declarative team tokens (#238): idempotently seed the single-tenant host's
 * store from a mounted path or inline JSON. A worker is seeded by its
 * supervisor, never from its own environment; its bind is the UDS. A refusal
 * fails boot before the host serves.
 */
const bootDeclarativeTeamTokens = async (deps: HostDeps, routedTenant: TenantId): Promise<Result<number, HostError>> => {
  if (deps.bind?.unix !== undefined) return ok(0);
  const { config, logger } = deps;
  const source = resolveBootstrapText(
    "TEAM_TOKENS_BOOTSTRAP",
    config.TEAM_TOKENS_BOOTSTRAP_PATH,
    config.TEAM_TOKENS_BOOTSTRAP,
    readBootstrapFile,
  );
  if (!source.ok) return source;
  if (source.value === undefined) return ok(0);
  const seeds = parseTeamTokensBootstrap(source.value.source, source.value.raw);
  if (!seeds.ok) return seeds;
  const seeded = await seedTeamTokensIntoStore(routedTokenStore(deps, routedTenant), seeds.value, Date.now, logger);
  if (!seeded.ok) return seeded;
  if (seeded.value > 0) {
    logger.info("Team tokens seeded from declarative bootstrap", { count: seeded.value, source: source.value.source });
  }
  return seeded;
};

const wireHostHitl = (
  deps: HostDeps,
  runtime: HostRuntime,
  routedTenant: TenantId,
  runAuthority: RunAuthorityWiring,
): Promise<HitlWiring> =>
  wireHitlRunEngine({
    config: deps.config,
    sharedInfra: deps.sharedInfra,
    routedTenant,
    logger: deps.logger,
    runAuthority,
    queueBackend: deps.queueBackend,
    getHostState: runtime.hostState.get,
    audit: runtime.audit.log,
    concurrency: { get: runtime.concurrency.get, set: runtime.concurrency.set },
    circuit: circuitPortOf(runtime),
  });

/**
 * Boot order: review settings → startup → team tokens → catalog → run-authority
 * wiring → capabilities → ready → HITL → router → server → sync loop → Redis
 * probe. A
 * settings refusal comes before Redis is asked; a catalog or identity refusal,
 * before a capability connects or a port is bound. One wiring feeds both the
 * router and HITL, so a run's start-time custody is visible on resume.
 */
export const createHost = async (deps: HostDeps): Promise<Result<HostInstance, HostError>> => {
  const { config, git, loader, redis, sharedInfra, logger } = deps;
  const routedTenant: TenantId = deps.tenant ?? DEFAULT_TENANT_ID;
  const runtime = createHostRuntime(config, deps.auditLogger ?? sharedInfra.logger);
  const resources = createHostResources();

  const page = await bootReviewSettings(config, logger);
  if (!page.ok) return page;
  const startupResult = await executeStartup({ config, redis, git, loader, logger });
  if (!startupResult.ok) return startupResult as Result<never, HostError>;
  const { registry, sha, syncConfig } = startupResult.value;
  const seededTokens = await bootDeclarativeTeamTokens(deps, routedTenant);
  if (!seededTokens.ok) return seededTokens;

  const wiring = bootRunAuthorityWiring(deps, routedTenant, runtime.audit.log);
  if (!wiring.ok) return wiring;

  const connected = await connectCapabilities(deps);
  if (!connected.ok) return connected;
  const ready = await markHostReady(deps, runtime, connected.value, registry, sha);
  if (!ready.ok) return ready;
  resources.capabilities.set(connected.value);

  foldRegistryConcurrency(runtime.concurrency, registry);

  const hitl = await wireHostHitl(deps, runtime, routedTenant, wiring.value);
  if (hitl.kind === "enabled") resources.hitl.set(hitl.engine);

  const getCapabilities = (): readonly CapabilityHandle[] => resources.capabilities.peek() ?? [];
  const app = createRouter(
    buildRouterDeps(deps, runtime, getCapabilities, { wiring: wiring.value, routedTenant }, { ...routerHitlDeps(hitl), ...page.value }),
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
