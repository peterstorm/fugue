import { safeErrorMessage } from "@fuguejs/framework";
import type { QueueBackend } from "@fuguejs/framework";
import type { LogPort } from "../ports.js";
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
