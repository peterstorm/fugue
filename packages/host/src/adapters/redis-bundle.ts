/**
 * The supervisor's Redis ports (connectivity, data, pub/sub, ACL admin, audit
 * stream) over one command connection plus one subscriber connection. An
 * adapter rather than part of `main-supervisor.ts` so the error-listener wiring
 * is testable through the injected `createClient`.
 */

import type { Result } from "@fuguejs/framework";
import { ok, err } from "@fuguejs/framework";
import type { HostError } from "../domain/host-error.js";
import type { LogPort, RedisConnectivityPort, RedisPort, RedisPubSubPort } from "../ports.js";
import type { RedisAclAdminPort } from "../supervisor/secrets/redis-acl-provisioner.js";
import type { AuditStreamPort } from "../supervisor/audit/audit-sink-log-redis.js";
import {
  attachRedisErrorListener,
  createIoredisRedisPort,
  defaultIoredisFactory,
  ensureConnected,
  pingPortOf,
  redisCallOf,
} from "./redis-connectivity.js";
import type { RedisClientFactory } from "./redis-connectivity.js";
import {
  disconnectRedisClients,
  redisOperationFailure,
  redisUrlRedactions,
} from "../entrypoint-wiring.js";

export interface RedisBundle {
  readonly connectivity: RedisConnectivityPort;
  readonly redis: RedisPort;
  readonly pubsub: RedisPubSubPort;
  /** Privileged: the grace-window purge deletes a tenant's scoped user, which cannot revoke itself. */
  readonly aclAdmin: RedisAclAdminPort;
  readonly auditStream: AuditStreamPort;
  readonly disconnect: () => Promise<void>;
}

/** @param redisUrl may carry credentials; every error raised here is redacted. */
export const createRedisBundle = async (
  redisUrl: string,
  logger: LogPort,
  createClient?: RedisClientFactory,
): Promise<Result<RedisBundle, HostError>> => {
  try {
    const makeClient = createClient ?? (await defaultIoredisFactory());
    const clientOptions = { maxRetriesPerRequest: 3, lazyConnect: true } as const;
    const client = makeClient(redisUrl, clientOptions);
    const subClient = makeClient(redisUrl, clientOptions);
    // Before either can dial: this process has no uncaughtException handler,
    // and an unlistened connection reset would take every tenant worker down.
    attachRedisErrorListener(client, logger, { client: "command" });
    attachRedisErrorListener(subClient, logger, { client: "pubsub" });
    const redisRedactions = redisUrlRedactions(redisUrl);
    const redisFailure = (operation: string, error: unknown): HostError =>
      redisOperationFailure(operation, error, redisRedactions);

    const connectivity: RedisConnectivityPort = pingPortOf(client, (error) => redisFailure("PING", error));
    const redis = createIoredisRedisPort(client, redisFailure);
    const redisCall = redisCallOf(redisFailure);

    const pubsub: RedisPubSubPort = {
      publish: (channel, message) =>
        redisCall(() => `PUBLISH ${channel}`, async () => { await client.publish(channel, message); }),
      subscribe: (channel, handler) =>
        redisCall(() => `SUBSCRIBE ${channel}`, async () => {
          await ensureConnected(subClient);
          // Named so unsubscribe detaches exactly this listener from the shared
          // connection; otherwise each cycle leaks one and a resubscribe double-delivers.
          const onMessage = (receivedChannel: string, message: string): void => {
            if (receivedChannel === channel) handler(message);
          };
          subClient.on("message", onMessage);
          await subClient.subscribe(channel);
          return {
            unsubscribe: async () => {
              // Listener first, so no delivery reaches the handler even if UNSUBSCRIBE rejects.
              subClient.off("message", onMessage);
              await subClient.unsubscribe(channel);
            },
          };
        }),
    };

    const aclCommand = async (
      subcommand: "SETUSER" | "DELUSER",
      username: string,
      rules: readonly string[],
    ): Promise<Result<void, HostError>> => {
      try {
        await ensureConnected(client);
        await client.call("ACL", subcommand, username, ...rules);
        return ok(undefined);
      } catch (error) {
        return err(redisFailure(`ACL ${subcommand} ${username}`, error));
      }
    };

    const aclAdmin: RedisAclAdminPort = {
      setUser: (username, rules) => aclCommand("SETUSER", username, rules),
      delUser: (username) => aclCommand("DELUSER", username, []),
    };

    // No catch: `AuditStreamPort` is a plain Promise; `createRedisStreamAuditSink` owns the catch.
    const auditStream: AuditStreamPort = {
      xAdd: async (streamKey, fields) => {
        await ensureConnected(client);
        const id = await client.xadd(streamKey, "*", ...Object.entries(fields).flat());
        return String(id);
      },
    };

    return ok({
      connectivity,
      redis,
      pubsub,
      aclAdmin,
      auditStream,
      disconnect: () => disconnectRedisClients([
        { name: "command", quit: () => client.quit() },
        { name: "subscriber", quit: () => subClient.quit() },
      ]),
    });
  } catch (error) {
    return err(redisOperationFailure("Redis init", error, redisUrlRedactions(redisUrl)));
  }
};
