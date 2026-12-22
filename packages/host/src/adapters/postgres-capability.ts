/**
 * The `db` capability (host boot, ADR-0122): `@fuguejs/pg` over POSTGRES_URL, or
 * `undefined` when it is unset. Building it dials nothing; boot awaits the
 * handle's `connect()`, so a wrong URL stops the host before it serves.
 */

import type { CapabilityHandle } from "@fuguejs/framework";
import { createPgAdapter } from "@fuguejs/pg";
import type { HostConfig } from "../domain/config.js";

/** `factory` is a test seam. */
export const buildPostgresCapability = (
  config: Pick<HostConfig, "POSTGRES_URL" | "POSTGRES_POOL_MAX">,
  factory: typeof createPgAdapter = createPgAdapter,
): CapabilityHandle<"db"> | undefined =>
  config.POSTGRES_URL === undefined
    ? undefined
    : factory({
        connectionString: config.POSTGRES_URL.connectionString,
        ...(config.POSTGRES_POOL_MAX === undefined ? {} : { poolSize: config.POSTGRES_POOL_MAX }),
      });
