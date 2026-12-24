/**
 * The supervisor's Redis ports (connectivity, data, pub/sub, ACL admin, audit
 * stream) over one command connection plus one subscriber connection. An
 * adapter rather than part of `main-supervisor.ts` so the error-listener wiring
 * is testable through the injected `createClient`.
 */

import type { Redis as IoRedis } from "ioredis";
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
  quitOrDrop,
  REDIS_COMMAND_TIMEOUT_MS,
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

type RedisFailure = (operation: string, error: unknown) => HostError;

const pubSubPortOf = (client: IoRedis, subClient: IoRedis, redisFailure: RedisFailure): RedisPubSubPort => {
  const redisCall = redisCallOf(redisFailure);
  return {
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
};

const aclAdminPortOf = (client: IoRedis, redisFailure: RedisFailure): RedisAclAdminPort => {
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

  return {
    setUser: (username, rules) => aclCommand("SETUSER", username, rules),
    delUser: (username) => aclCommand("DELUSER", username, []),
  };
};

// No catch: `AuditStreamPort` is a plain Promise; `createRedisStreamAuditSink` owns the catch.
const auditStreamPortOf = (client: IoRedis): AuditStreamPort => ({
  xAdd: async (streamKey, fields) => {
    await ensureConnected(client);
    const id = await client.xadd(streamKey, "*", ...Object.entries(fields).flat());
    return String(id);
  },
});

/** @param redisUrl may carry credentials; every error raised here is redacted. */
export const createRedisBundle = async (
  redisUrl: string,
  logger: LogPort,
  createClient?: RedisClientFactory,
): Promise<Result<RedisBundle, HostError>> => {
  try {
    const makeClient = createClient ?? (await defaultIoredisFactory());
    const clientOptions = {
      maxRetriesPerRequest: 3,
      commandTimeout: REDIS_COMMAND_TIMEOUT_MS,
      // A command already reported as failed must not run after a reconnect.
      autoResendUnfulfilledCommands: false,
      lazyConnect: true,
    } as const;
    const client = makeClient(redisUrl, clientOptions);
    const subClient = makeClient(redisUrl, clientOptions);
    // Before either can dial: this process has no uncaughtException handler,
    // and an unlistened connection reset would take every tenant worker down.
    attachRedisErrorListener(client, logger, { client: "command" });
    attachRedisErrorListener(subClient, logger, { client: "pubsub" });
    const redisRedactions = redisUrlRedactions(redisUrl);
    const redisFailure = (operation: string, error: unknown): HostError =>
      redisOperationFailure(operation, error, redisRedactions);

    const commandPing = pingPortOf(client, (error) => redisFailure("PING", error));
    const subscriberPing = pingPortOf(subClient, (error) => redisFailure("PING subscriber", error));
    // A subscriber only listens, so without a ping it would never notice a dead connection.
    const connectivity: RedisConnectivityPort = {
      ping: async () => {
        const command = await commandPing.ping();
        return command.ok && subClient.status === "ready" ? subscriberPing.ping() : command;
      },
    };
    const redis = createIoredisRedisPort(client, redisFailure);

    return ok({
      connectivity,
      redis,
      pubsub: pubSubPortOf(client, subClient, redisFailure),
      aclAdmin: aclAdminPortOf(client, redisFailure),
      auditStream: auditStreamPortOf(client),
      disconnect: () => disconnectRedisClients([
        { name: "command", quit: () => quitOrDrop(client) },
        { name: "subscriber", quit: () => quitOrDrop(subClient) },
      ]),
    });
  } catch (error) {
    return err(redisOperationFailure("Redis init", error, redisUrlRedactions(redisUrl)));
  }
};
