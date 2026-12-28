import { err, ok } from "@fuguejs/framework";
import { markTeam } from "../../domain/auth.js";
import type { SupervisorDeps } from "../../supervisor/supervisor.js";
import { markTenant } from "../../domain/tenant.js";
import type { Tenant } from "../../domain/tenant.js";
import type { LogPort, RedisConnectivityPort } from "../../ports.js";
import type { AuthenticateTeamsBot } from "../../supervisor/teams-tenant.js";
import { tid } from "./tenant-id.js";

/** What the supervisor integration tests share: one platform key, one socket folder, a live Redis and no logs. */
export const KEY = "internal-hmac-not-a-secret";
export const UDS_DIR = "/run/fugue";
export const silentLog: LogPort = { info: () => {}, warn: () => {}, error: () => {} };
export const aliveRedis: RedisConnectivityPort = { ping: async () => ok(undefined) };

/** No message from Teams is for a bot of these tenants. */
export const noTeamsBot: AuthenticateTeamsBot = async () => err({ kind: "unauthorized", reason: "invalid token" });

/** The tenant `id`, owned by the team `<id>-team`. */
export const makeTenant = (id: string): Tenant => markTenant(tid(id), markTeam(`${id}-team`));

export const baseConfig: SupervisorDeps["config"] = {
  PORT: 0,
  WORKER_UDS_DIR: UDS_DIR,
  FUGUE_SUPERVISOR_HMAC_KEY: KEY,
  REDIS_PROBE_INTERVAL_MS: 1_000_000, // never fires during a test
  DRAIN_TIMEOUT_MS: 5_000,
  MAX_DAG_TIMEOUT_MS: 5_000,
};
