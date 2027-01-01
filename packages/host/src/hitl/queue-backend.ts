import { safeErrorMessage } from "@fuguejs/framework";
import type { QueueBackend } from "@fuguejs/framework";
import type { RedisAclCredential } from "../adapters/redis-connectivity.js";
import type { TenantId } from "../domain/tenant.js";
import type { LogPort } from "../ports.js";
import { createRedisWakeupBackend } from "./adapters/redis-wakeup-queue.js";
import { selectHitlNotifierTransport } from "./notifier-transport.js";
import type { HitlTransportConfig } from "./notifier-transport.js";

export type HitlQueueConfig = HitlTransportConfig & { readonly REDIS_URL: string };

type BullMqFactory = (redisUrl: string) => QueueBackend;
type LoadBullMqFactory = () => Promise<BullMqFactory>;

const loadBullMqFactory: LoadBullMqFactory = async () => {
  const { createBullMQBackend } = await import("@fuguejs/framework/bullmq");
  return createBullMQBackend;
};

/** Build the optional HITL queue without loading BullMQ when HITL is disabled. */
export const createHitlQueueBackend = async (
  config: HitlQueueConfig,
  logger: Pick<LogPort, "info">,
  load: LoadBullMqFactory = loadBullMqFactory,
): Promise<QueueBackend | undefined> => {
  if (selectHitlNotifierTransport(config).kind === "disabled") return undefined;

  const createBackend = await load();
  const backend = createBackend(config.REDIS_URL);
  logger.info("HITL queue backend (BullMQ) constructed");
  return backend;
};

export interface WorkerHitlQueueDeps {
  readonly tenant: TenantId;
  /** The worker's scoped ACL credential: every connection it opens authenticates as it (#229). */
  readonly aclCredential: RedisAclCredential | undefined;
  readonly logger: LogPort;
  /** Tests may substitute the wakeup backend; production uses the tenant-scoped Redis one. */
  readonly createWakeupBackend?: typeof createRedisWakeupBackend;
}

/**
 * A tenant worker's HITL queue (ADR-0145): its own keyspace under
 * `fugue:<tenant>:*`, driven by plain Redis commands the per-tenant ACL allows.
 * BullMQ runs Lua scripts and writes `bull:*` keys, both of which the ACL denies,
 * so a worker on it had to connect as the supervisor's admin user (#229).
 */
export const createWorkerHitlQueueBackend = async (
  config: HitlQueueConfig,
  deps: WorkerHitlQueueDeps,
): Promise<QueueBackend | undefined> => {
  if (selectHitlNotifierTransport(config).kind === "disabled") return undefined;

  const createBackend = deps.createWakeupBackend ?? createRedisWakeupBackend;
  const backend = await createBackend({
    redisUrl: config.REDIS_URL,
    aclCredential: deps.aclCredential,
    tenant: deps.tenant,
    logger: deps.logger,
  });
  deps.logger.info("HITL queue backend (tenant wakeup queue) constructed", { tenant: deps.tenant });
  return backend;
};

/** Close the optional backend without allowing cleanup failure to mask shutdown. */
export const closeHitlQueueBackend = async (
  backend: Pick<QueueBackend, "close"> | undefined,
  logger: Pick<LogPort, "error">,
): Promise<void> => {
  if (backend === undefined) return;
  try {
    await backend.close();
  } catch (error) {
    try {
      logger.error("Failed to close HITL queue backend", {
        error: safeErrorMessage(error),
      });
    } catch { // unread-failure: the logger itself failed here
      // Shutdown cleanup remains best-effort even when its logger is broken.
    }
  }
};
