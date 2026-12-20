/**
 * Capability Manager — lifecycle of CapabilityHandle instances.
 *
 * Mixed module: `topoSortHandles` is pure; `connectAll` / `closeAll` / `checkHealth` are
 * shell orchestration driving the handles' async hooks, kept here for cohesion with the
 * topo-sort they consume.
 *
 * @satisfies ADR-0051 — Extensible capability registry lifecycle management
 */

import type { Result } from "@fuguejs/framework";
import { ok, err, safeErrorMessage } from "@fuguejs/framework";
import type {
  CapabilityHandle,
  Capability,
  CapabilityRegistry,
  LlmClient,
  LlmPricingModel,
} from "@fuguejs/framework";
import type { HostError } from "./host-error.js";
import { logWithoutThrowingTo } from "./diagnostic-logging.js";

export type CapabilityHealth =
  | { readonly status: "healthy"; readonly name: string }
  | { readonly status: "unhealthy"; readonly name: string; readonly reason: string }
  | { readonly status: "no-check"; readonly name: string };

export interface CapabilityHealthReport {
  readonly overall: "healthy" | "degraded";
  readonly capabilities: readonly CapabilityHealth[];
}

// ---------------------------------------------------------------------------
// Topological Sort (pure)
// ---------------------------------------------------------------------------

type HandleIndex = ReadonlyMap<Capability, CapabilityHandle>;

/**
 * Index handles by capability name, refusing a duplicate name (last-writer-wins would drop
 * one) and a null client (a malformed adapter must fail at boot, not surface later as a
 * phantom `missing-capability`).
 */
const indexHandles = (handles: readonly CapabilityHandle[]): Result<HandleIndex, HostError> => {
  const byName = new Map<Capability, CapabilityHandle>();
  for (const handle of handles) {
    if (byName.has(handle.name)) {
      return err({
        kind: "internal-invariant-violated",
        message: `Duplicate capability handle for '${handle.name}' — one handle per capability`,
        context: { capability: handle.name },
      });
    }
    // The type says non-null, but a malformed JS adapter can still hand us one.
    if (handle.client == null) {
      return err({
        kind: "internal-invariant-violated",
        message: `Capability handle '${handle.name}' has a null client — the adapter must construct its client at factory time`,
        context: { capability: handle.name },
      });
    }
    byName.set(handle.name, handle);
  }
  return ok(byName);
};

/**
 * Connect order: every `dependsOn` entry before its dependent, index order otherwise. Err
 * when a dependency names no indexed handle or a cycle closes.
 */
const dependencyOrderOf = (byName: HandleIndex): Result<readonly CapabilityHandle[], HostError> => {
  const visited = new Set<Capability>();
  const visiting = new Set<Capability>();
  const sorted: CapabilityHandle[] = [];

  const visit = (name: Capability): HostError | null => {
    if (visited.has(name)) return null;
    if (visiting.has(name)) {
      return {
        kind: "internal-invariant-violated",
        message: `Capability dependency cycle detected involving '${name}'`,
        context: { capability: name },
      };
    }

    visiting.add(name);
    const handle = byName.get(name);
    for (const dep of handle?.dependsOn ?? []) {
      if (!byName.has(dep)) {
        return {
          kind: "internal-invariant-violated",
          message: `Capability '${name}' depends on '${dep}', but no '${dep}' handle is registered`,
          context: { capability: name, missingDependency: dep },
        };
      }
      const depError = visit(dep);
      if (depError) return depError;
    }
    visiting.delete(name);
    visited.add(name);
    if (handle) sorted.push(handle);
    return null;
  };

  for (const name of byName.keys()) {
    const error = visit(name);
    if (error) return err(error);
  }
  return ok(sorted);
};

/** Handles in connect order (dependencies first), or Err on a duplicate, null client, missing dependency or cycle. */
export const topoSortHandles = (
  handles: readonly CapabilityHandle[],
): Result<readonly CapabilityHandle[], HostError> => {
  const indexed = indexHandles(handles);
  return indexed.ok ? dependencyOrderOf(indexed.value) : indexed;
};

// ---------------------------------------------------------------------------
// Connect / Close (effectful — called by the imperative shell)
// ---------------------------------------------------------------------------

interface CloseFailure {
  readonly name: string;
  readonly error: string;
}

interface ConnectFailure {
  readonly error: HostError;
  /** Handles connected before the failure, in order; the caller must close them to avoid leaking pools and sockets. */
  readonly connected: readonly CapabilityHandle[];
  /** Cleanup failures already observed on the handle whose connect failed. */
  readonly cleanupFailures: readonly CloseFailure[];
}

type LifecycleLogMethod = (msg: string, data?: Record<string, unknown>) => void;
type LifecycleLogger = {
  readonly info?: LifecycleLogMethod;
  readonly warn?: LifecycleLogMethod;
  readonly error?: LifecycleLogMethod;
};
type ConnectLogger = Required<Pick<LifecycleLogger, "info" | "error">>;
type CloseLogger = Required<Pick<LifecycleLogger, "info" | "warn">>;
type LifecycleDiagnosticFallback = (diagnostic: string) => unknown;

const writeLifecycleFallback: LifecycleDiagnosticFallback = (diagnostic) =>
  process.stderr.write(diagnostic);

/** Lifecycle diagnostics must not alter control flow. */
const logLifecycleWithoutThrowing = (
  logger: LifecycleLogger,
  level: "info" | "warn" | "error",
  message: string,
  data: Record<string, unknown> | undefined,
  writeFallback: LifecycleDiagnosticFallback,
): void => logWithoutThrowingTo(logger, level, message, data ?? {}, writeFallback);

/**
 * Close, best-effort, the handle whose connect failed: its adapter may have opened resources at
 * factory time (a pg Pool), and the caller closes only the connected prefix. A close failure is
 * returned as cleanup evidence, subordinate to the connect error.
 */
const closeAfterFailedConnect = async (
  handle: CapabilityHandle,
  logger: ConnectLogger,
  writeFallback: LifecycleDiagnosticFallback,
): Promise<readonly CloseFailure[]> => {
  if (!handle.close) return [];
  try {
    await handle.close();
    return [];
  } catch (closeError) {
    const cleanupError = safeErrorMessage(closeError);
    logLifecycleWithoutThrowing(
      logger,
      "error",
      `Capability '${handle.name}' failed to close after connect failure`,
      { error: cleanupError },
      writeFallback,
    );
    return [{ name: handle.name, error: cleanupError }];
  }
};

/** Connect one handle; on failure, close it and return the connect error with its cleanup evidence. */
const connectHandle = async (
  handle: CapabilityHandle,
  logger: ConnectLogger,
  writeFallback: LifecycleDiagnosticFallback,
): Promise<Result<void, Omit<ConnectFailure, "connected">>> => {
  if (!handle.connect) return ok(undefined);
  logLifecycleWithoutThrowing(logger, "info", `Connecting capability '${handle.name}'...`, undefined, writeFallback);
  try {
    await handle.connect();
    logLifecycleWithoutThrowing(logger, "info", `Capability '${handle.name}' connected`, undefined, writeFallback);
    return ok(undefined);
  } catch (e) {
    const message = safeErrorMessage(e);
    logLifecycleWithoutThrowing(
      logger,
      "error",
      `Capability '${handle.name}' failed to connect`,
      { error: message },
      writeFallback,
    );
    return err({
      error: {
        kind: "internal-invariant-violated",
        message: `Capability '${handle.name}' failed to connect: ${message}`,
        context: { capability: handle.name },
      },
      cleanupFailures: await closeAfterFailedConnect(handle, logger, writeFallback),
    });
  }
};

/** Connect in topological order; stops on first failure, the Err carrying the connected prefix. */
export const connectAll = async (
  handles: readonly CapabilityHandle[],
  logger: ConnectLogger,
  writeFallback: LifecycleDiagnosticFallback = writeLifecycleFallback,
): Promise<Result<void, ConnectFailure>> => {
  const connected: CapabilityHandle[] = [];
  for (const handle of handles) {
    const outcome = await connectHandle(handle, logger, writeFallback);
    if (!outcome.ok) return err({ ...outcome.error, connected });
    connected.push(handle);
  }
  return ok(undefined);
};

/**
 * Close in reverse order (dependencies last), best-effort. Returns the failures so the caller
 * can report a non-clean shutdown.
 */
export const closeAll = async (
  handles: readonly CapabilityHandle[],
  logger: CloseLogger,
  writeFallback: LifecycleDiagnosticFallback = writeLifecycleFallback,
): Promise<readonly CloseFailure[]> => {
  const failures: CloseFailure[] = [];
  const reversed = [...handles].reverse();
  for (const handle of reversed) {
    if (!handle.close) continue;

    try {
      await handle.close();
      logLifecycleWithoutThrowing(
        logger,
        "info",
        `Capability '${handle.name}' closed`,
        undefined,
        writeFallback,
      );
    } catch (caught) {
      const error = safeErrorMessage(caught);
      // Record the close outcome before attempting secondary diagnostics.
      failures.push({ name: handle.name, error });
      logLifecycleWithoutThrowing(
        logger,
        "warn",
        `Capability '${handle.name}' failed to close`,
        { error },
        writeFallback,
      );
    }
  }
  return failures;
};

// ---------------------------------------------------------------------------
// Health Check (effectful aggregation)
// ---------------------------------------------------------------------------

/** Run every declared health check and aggregate. Never throws. */
export const checkHealth = async (
  handles: readonly CapabilityHandle[],
): Promise<CapabilityHealthReport> => {
  const results: CapabilityHealth[] = [];

  for (const handle of handles) {
    try {
      const healthCheck = handle.healthCheck;
      if (healthCheck === undefined) {
        results.push({ status: "no-check", name: handle.name });
        continue;
      }
      const result = await healthCheck();
      if (result.ok) {
        results.push({ status: "healthy", name: handle.name });
      } else {
        results.push({ status: "unhealthy", name: handle.name, reason: result.error });
      }
    } catch (e) {
      results.push({
        status: "unhealthy",
        name: handle.name,
        reason: safeErrorMessage(e),
      });
    }
  }

  return {
    overall: results.some(({ status }) => status === "unhealthy") ? "degraded" : "healthy",
    capabilities: results,
  };
};

// ---------------------------------------------------------------------------
// Utility: extract client map from handles
// ---------------------------------------------------------------------------

/** Run-scoped transformations applied while extracting boot capability clients. */
export type CapabilityClientDecorators = {
  readonly llm?: (
    name: Capability,
    client: LlmClient,
    pricingModel: LlmPricingModel,
  ) => LlmClient;
};

export const runScopedLlmFacade = (
  metered: LlmClient,
  aliases: Readonly<Record<string, unknown>>,
): LlmClient => {
  const facade: Record<string, unknown> = Object.create(null);
  const bind = (operation: "sendStructured" | "sendWithTools"): unknown =>
    metered[operation].bind(metered);

  facade.sendStructured = bind("sendStructured");
  facade.sendWithTools = bind("sendWithTools");
  // The provider is data, not an operation: forwarded so LLM spans can name it.
  if (metered.provider !== undefined) facade.provider = metered.provider;
  for (const [alias, operation] of Object.entries(aliases)) {
    if (alias === "sendStructured" || alias === "sendWithTools") {
      throw new Error(`runScopedOperations cannot replace standard operation '${alias}'`);
    }
    if (operation !== "sendStructured" && operation !== "sendWithTools") {
      throw new Error(
        `runScopedOperations alias '${alias}' names unknown operation '${String(operation)}'`,
      );
    }
    facade[alias] = bind(operation);
  }
  return Object.freeze(facade) as unknown as LlmClient;
};

/**
 * The boot-scoped static client set every run's node context starts from; a brokered run's
 * minted scope handles are merged over it at dispatch (SC-005).
 *
 * Trust boundary: the cast restores the per-handle `name ↔ client` correlation erased by
 * widening to `CapabilityHandle[]`. ADR-0053 allows exactly two such correlation casts: this
 * one and `handleRecordOf` in `adapters/capability-authority.ts`. Do not add a third. Adapter
 * authors are trusted to pair names with matching clients; nothing re-verifies the shape.
 *
 * `topoSortHandles` already rejects duplicates at boot; the guard here is defence in depth.
 * LLM handles become run-scoped metered facades.
 */
export const extractClients = (
  handles: readonly CapabilityHandle[],
  decorators: CapabilityClientDecorators = {},
): Partial<{ readonly [K in Capability]: CapabilityRegistry[K] }> => {
  const clients: Partial<Record<Capability, unknown>> = {};
  for (const handle of handles) {
    if (Object.hasOwn(clients, handle.name)) {
      throw new Error(
        `extractClients: duplicate capability handle name '${handle.name}' — ` +
          `topoSortHandles should have rejected this at boot. This is a wiring bug.`,
      );
    }
    // Aliases are declarative data interpreted here, so adapter code never gets a run-scoped
    // callback in which it could retain the boot client.
    if (handle.clientKind === "llm" && decorators.llm !== undefined) {
      const metered = decorators.llm(
        handle.name,
        handle.client,
        handle.pricingModel,
      );
      clients[handle.name] = handle.runScopedOperations === undefined
        ? metered
        : runScopedLlmFacade(metered, handle.runScopedOperations);
    } else {
      clients[handle.name] = handle.client;
    }
  }
  return clients as Partial<{ [K in Capability]: CapabilityRegistry[K] }>;
};
