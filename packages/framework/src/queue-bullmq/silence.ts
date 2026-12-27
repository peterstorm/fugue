// Detects a Redis connection that is open but dead, as after a failover: the old
// server is gone, nothing closed the socket, and TCP takes minutes to give up.

import { connect as connectTcp } from "node:net";
import type { Socket } from "node:net";
import { connect as connectTls } from "node:tls";
import { AbstractConnector } from "ioredis";
import type { RedisOptions } from "ioredis";

export interface SilenceChecks {
  readonly everyMs: number;
  /** Checks in a row that find a write unanswered. The first may come right after the write. */
  readonly maxUnanswered: number;
}

/** Drops after 15 to 20 s. A BullMQ worker's blocking read may rightly take 10 s to be answered. */
export const SILENCE_CHECKS: SilenceChecks = { everyMs: 5_000, maxUnanswered: 4 };

/**
 * Destroy `socket` when it was written to and nothing has come back; ioredis then
 * reconnects as after any lost connection. Counts checks, not time, so a process
 * that was suspended does not take its own pause for silence.
 */
export const dropWhenSilent = (
  socket: Pick<Socket, "bytesWritten" | "on" | "once" | "destroy">,
  checks: SilenceChecks,
): void => {
  let writtenWhenAnswered = 0;
  let unanswered = 0;
  socket.on("data", () => {
    writtenWhenAnswered = socket.bytesWritten;
    unanswered = 0;
  });
  const timer = setInterval(() => {
    unanswered = socket.bytesWritten > writtenWhenAnswered ? unanswered + 1 : 0;
    if (unanswered < checks.maxUnanswered) return;
    clearInterval(timer);
    socket.destroy(new Error(`Redis did not answer for ${checks.everyMs * (checks.maxUnanswered - 1)} ms or more; reconnecting`));
  }, checks.everyMs);
  timer.unref();
  socket.once("close", () => clearInterval(timer));
};

/**
 * An ioredis `Connector` whose connections are dropped when Redis goes silent.
 * Not ioredis's own socket timeout: its timer outlives a reconnect and then
 * drops the new, healthy connection.
 */
export const silenceDetecting = (checks: SilenceChecks): NonNullable<RedisOptions["Connector"]> =>
  class extends AbstractConnector {
    readonly #options: RedisOptions;

    // ioredis types the argument `unknown`; it passes the client's own options.
    constructor(options: unknown) {
      const redisOptions = options as RedisOptions;
      super(redisOptions.disconnectTimeout ?? 2_000);
      this.#options = redisOptions;
    }

    async connect(): Promise<Socket> {
      this.connecting = true;
      const { host = "localhost", port = 6379, family, path, tls } = this.#options;
      const target = path ? { path } : { host, port, family };
      // ioredis has replaced the name of a TLS profile it knows with that profile's settings.
      // Another name means TLS with the default settings, as in ioredis's own connector.
      const socket = tls === undefined ? connectTcp(target) : connectTls({ ...target, ...(typeof tls === "string" ? {} : tls) });
      this.stream = socket;
      socket.once("error", (error) => { this.firstError = error; });
      dropWhenSilent(socket, checks);
      return socket;
    }
  };
