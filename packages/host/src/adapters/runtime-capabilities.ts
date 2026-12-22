/**
 * The capability set and shared infrastructure both host entrypoints wire.
 *
 * `main.ts` and `worker-main.ts` must present DAGs the same runtime. Each optional
 * capability is gated (absent config → no handle → a `requires` DAG fails the
 * boot capability check), so if the entrypoints diverged the same DAG would boot
 * under one topology and be rejected under the other.
 */

import type { CapabilityHandle } from "@fuguejs/framework";
import { createHttpCapability, systemClock } from "@fuguejs/framework";
import type { HostConfig } from "../domain/config.js";
import type { LogPort, SharedInfra } from "../ports.js";
import type { ObservabilityRuntime } from "./observability.js";
import { createInMemorySpendLedger } from "./spend-ledger-memory.js";
import { buildDocumentsCapability, describeDocumentsAdapter } from "./documents-capability.js";
import { buildCdratorCapability } from "./cdrator-capability.js";
import { buildOracleCapability, connectStringHost } from "./oracle-capability.js";
import { buildPostgresCapability } from "./postgres-capability.js";
import {
  createHostLlmClient,
  hostLlmPricingModel,
} from "../entrypoint-wiring.js";
import { createLocalGitAdapter, createBunGitAdapter } from "./git-sync.js";
import { createModuleLoader } from "./module-loader.js";
import { logWithoutThrowing } from "../diagnostic-logging.js";

/**
 * The capability array for a host. `logContext` (the worker's `{ tenant }`) is
 * merged into every selection log line. The built-ins `http` and `clock` are
 * always present: they reach `ctx.http` / `ctx.clock` only through this array.
 */
export const buildRuntimeCapabilities = async (
  config: HostConfig,
  logger: LogPort,
  logContext: Record<string, unknown> = {},
): Promise<CapabilityHandle[]> => {
  const capabilities: CapabilityHandle[] = [
    createHttpCapability(),
    { name: "clock", client: systemClock },
  ];

  // `describe` is a thunk: it reads config fields guaranteed only once the adapter resolved.
  const wire = (
    handle: CapabilityHandle | undefined,
    describe: () => string,
  ): void => {
    if (handle === undefined) return;
    capabilities.push(handle);
    logWithoutThrowing(logger, "info", describe(), logContext);
  };

  // ADR-0052.
  wire(
    await buildDocumentsCapability(config),
    () => `documents capability: ${describeDocumentsAdapter(config)}`,
  );

  // FR-060.
  wire(
    buildCdratorCapability(config),
    () => `authedHttp capability: @fuguejs/http-auth targeting ${config.CDRATOR_URL}`,
  );

  // FR-031/FR-033. Logs only the connect string's host, never credentials (FR-041/SC-008).
  wire(
    buildOracleCapability(config, logger),
    () =>
      `oracle capability: @fuguejs/oracle targeting ${connectStringHost(config.ORACLE_CONNECT_STRING!)}`,
  );

  // ADR-0122.
  wire(
    buildPostgresCapability(config),
    () => `db capability: @fuguejs/pg targeting ${config.POSTGRES_URL?.target}`,
  );

  return capabilities;
};

/**
 * The shared infrastructure, git adapter and module loader every host needs.
 * A DAGS_LOCAL_PATH means the DAGs are already on disk and must not be cloned.
 */
export const buildRuntimeDeps = async (
  config: HostConfig,
  redis: SharedInfra["redis"],
  logger: LogPort,
  observability: Pick<ObservabilityRuntime, "tracer" | "observer" | "contentFilter">,
  logContext: Record<string, unknown> = {},
): Promise<{
  readonly sharedInfra: SharedInfra;
  readonly git: ReturnType<typeof createBunGitAdapter>;
  readonly loader: ReturnType<typeof createModuleLoader>;
}> => {
  const capabilities = await buildRuntimeCapabilities(config, logger, logContext);
  const sharedInfra: SharedInfra = {
    llm: await createHostLlmClient(config),
    llmPricingModel: hostLlmPricingModel(config),
    redis,
    // Role `redis-fallback`: `createNodeContextForDag` prefers a namespaced Redis
    // ledger and uses this one only on a loud downgrade.
    spendLedger: createInMemorySpendLedger(),
    tracer: observability.tracer,
    observer: observability.observer,
    contentFilter: observability.contentFilter,
    prompts: null,
    logger,
    capabilities,
  };
  const isLocalMode = config.DAGS_LOCAL_PATH !== undefined && config.DAGS_LOCAL_PATH !== "";
  const git = isLocalMode ? createLocalGitAdapter() : createBunGitAdapter();
  const loader = createModuleLoader(logger);
  return { sharedInfra, git, loader };
};
