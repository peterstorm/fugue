// Dead-letter handler. Must not import bullmq, ioredis or queue-bullmq/** (check-imports.ts).

import type { WorkerHandle, DeadLetterNotifier, DeadLetterOpts } from "./types.js";
import { fwLogger } from "../logger.js";

/** Notify once when a job exhausts its queue-level retries (FR-044, SC-008). */
export function attachDeadLetterHandler(
  worker: WorkerHandle,
  notifier: DeadLetterNotifier,
  opts: DeadLetterOpts,
): void {
  worker.onExhausted(async (id, err, attempts) => {
    // A malformed attempts count is logged, not fatal: the notification matters more.
    if (
      typeof attempts !== "number" ||
      !Number.isFinite(attempts) ||
      attempts <= 0
    ) {
      fwLogger().error(
        `[dead-letter] malformed attempts=${String(attempts)} for exhausted job ${id} — sending notification anyway`,
      );
    }

    const recipients = opts.getRecipients(id, err);

    if (recipients.length === 0) {
      fwLogger().warn(
        `[dead-letter] no recipients for exhausted job ${id} (attempts=${attempts}) — skipping notify`,
      );
      return;
    }

    const message = opts.formatMessage(id, err);

    // Propagate a notifier failure so worker handlers can escalate it;
    // swallowing it would hide the failure exactly when visibility matters.
    try {
      await notifier.notify(recipients, message);
    } catch (notifyErr) {
      fwLogger().error(
        `[dead-letter] notification failed for exhausted job ${id} (attempts=${attempts}):`,
        notifyErr,
      );
      throw notifyErr instanceof Error
        ? notifyErr
        : new Error(`dead-letter notify failed: ${String(notifyErr)}`);
    }
  });
}
