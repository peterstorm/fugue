/**
 * Circuit Guard — the circuit breaker protocol (get → attemptReset → set → isAllowed →
 * consumeTestRequest → set → execute → recordSuccess/Failure → set) as composable functions,
 * preventing ordering bugs and missed state writes.
 *
 * markSuccess/markFailure require the CircuitPermit only checkCircuit mints, so "mark without
 * check" does not compile. TypeScript is not linear: it cannot prove a permit is eventually
 * marked or not reused; the handler owns that rule.
 *
 * In domain/ because the protocol is deterministic over an injected port; side effects are
 * confined to `port.set()`.
 */

import type { DagId } from "@fuguejs/framework";
import type { CircuitState } from "./circuit-breaker.js";
import { attemptReset, isAllowed, consumeTestRequest, recordSuccess, recordFailure, DEFAULTS } from "./circuit-breaker.js";

// ── Circuit Breaker Port + Config (domain concepts, so the dependency stays ports → domain)

/** Read/write handle over circuit state, backed by the shell's mutable Map. */
export type CircuitPort = {
  readonly get: (dagId: DagId) => CircuitState;
  readonly set: (dagId: DagId, s: CircuitState) => void;
};

/** From HostConfig CIRCUIT_BREAKER_* or a per-DAG override; omitted `cooldownMs` uses the 30s default. */
export type CircuitConfig = {
  readonly threshold: number;
  readonly windowMs: number;
  readonly cooldownMs?: number | undefined;
};

/** Matches the defaults in HostConfigSchema. */
export const DEFAULT_CIRCUIT_CONFIG: CircuitConfig = {
  threshold: DEFAULTS.threshold,
  windowMs: DEFAULTS.windowMs,
};

/** A DAG's circuit override merged field by field over the host default. */
export const effectiveCircuitConfig = (
  override: { readonly failureThreshold?: number | undefined; readonly resetTimeoutMs?: number | undefined } | undefined,
  host: CircuitConfig,
): CircuitConfig => ({
  threshold: override?.failureThreshold ?? host.threshold,
  windowMs: host.windowMs,
  cooldownMs: override?.resetTimeoutMs ?? host.cooldownMs,
});

// ── CircuitPermit Token ────────────────────────────────────────────────────

declare const __circuitPermitBrand: unique symbol;

/** Proof that `checkCircuit` allowed this request through. */
export interface CircuitPermit {
  readonly [__circuitPermitBrand]: void;
  readonly dagId: DagId;
  readonly port: CircuitPort;
}

// ── Guard Results ──────────────────────────────────────────────────────────

type CircuitCheckResult =
  | { readonly allowed: true; readonly permit: CircuitPermit }
  | { readonly allowed: false; readonly reason: "circuit-open" };

// ── Protocol Functions ─────────────────────────────────────────────────────

/**
 * The pre-execution protocol (attemptReset → isAllowed → consumeTestRequest), writing state
 * back. The permit must be passed to markSuccess or markFailure after execution.
 */
export const checkCircuit = (
  port: CircuitPort,
  dagId: DagId,
  now: number,
  config?: CircuitConfig,
): CircuitCheckResult => {
  let circuit = port.get(dagId);

  circuit = attemptReset(circuit, now, config?.cooldownMs);
  port.set(dagId, circuit);

  if (!isAllowed(circuit)) {
    return { allowed: false, reason: "circuit-open" };
  }

  if (circuit.state === "half-open") {
    circuit = consumeTestRequest(circuit);
    port.set(dagId, circuit);
  }

  const permit: CircuitPermit = { dagId, port } as unknown as CircuitPermit;
  return { allowed: true, permit };
};

/** In half-open state, heals the circuit back to closed. */
export const markSuccess = (permit: CircuitPermit, now: number): void => {
  const circuit = recordSuccess(permit.port.get(permit.dagId), now);
  permit.port.set(permit.dagId, circuit);
};

/** May open the circuit when the threshold is exceeded. */
export const markFailure = (
  permit: CircuitPermit,
  now: number,
  config: CircuitConfig = DEFAULT_CIRCUIT_CONFIG,
): void => {
  const circuit = recordFailure(permit.port.get(permit.dagId), now, config.threshold, config.windowMs);
  permit.port.set(permit.dagId, circuit);
};
