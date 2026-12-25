/**
 * The run-start seam's test adapters: one producer of each run-authority value
 * a row needs past admission, and one fake of the lifecycle that owns it.
 *
 *   - UNBROKERED_AUTHORITY: the decided plan admission answers for an admin's
 *     run on an unbrokered host (agent principal, nothing brokered).
 *   - admittedOf: the one test-side AdmittedRun producer (see its comment).
 *   - UNMETERED: the context's minted-LLM meter where no executor mints an LLM.
 *   - SILENT_LOGGER: the one logger that drops every line.
 *   - lifecycleFake: the real run-authority lifecycle over defaults for every
 *     dependency, so a row names only the dependencies it varies and a new
 *     lifecycle dependency is threaded through here alone.
 *   - handlesThrough: a capability authority handing every brokered bracket
 *     one handle over `broker`, as the wiring's does: originOf its authority.
 */

import { err, frameworkError, ok, type CapabilityBroker, type ScopedLlmMeter } from "@fuguejs/framework";
import { createRunAuthorityLifecycle } from "../../adapters/run-authority-lifecycle.js";
import type { CapabilityAuthority } from "../../domain/capability-authority-contract.js";
import type { RunAuthorityLifecycleDeps } from "../../domain/delegated-custody-contract.js";
import { epochMsOf } from "../../domain/duration.js";
import { originOf } from "../../domain/run-authority-views.js";
import type { LogPort } from "../../ports.js";

/** The one test-side AdmittedRun producer and the unbrokered authority, defined beside the domain's own fixtures. */
export { admittedOf, admittedWith, UNBROKERED_AUTHORITY } from "../../domain/__tests__/fixtures/admitted-run.js";

/** The context's minted-LLM meter where no executor mints an LLM: any call is a validation failure naming its node. */
export const UNMETERED: ScopedLlmMeter = (_capability, _binding, nodeId) =>
  err(frameworkError.validation(nodeId, "no LLM is minted under this fake"));

/** A capability authority handing each brokered bracket one handle over `broker`, minting as originOf its authority. */
export const handlesThrough = (broker: CapabilityBroker): CapabilityAuthority => ({
  forRun: (bound) => ({ broker, origin: originOf(bound.authority) }),
});

const unreached =
  (what: string) =>
  async (): Promise<never> => {
    throw new Error(what);
  };

/** A logger that drops every line: the one silent LogPort the run-authority fixtures and rows share. */
export const SILENT_LOGGER: LogPort = { info: () => {}, warn: () => {}, error: () => {} };

/**
 * The real run-authority lifecycle of an unbrokered host, each dependency
 * replaceable. By default a decided plan never establishes or re-establishes
 * (both throw), no handle is ever built (forRun throws), a release deletes
 * nothing, nothing is logged, and the clock is the wall clock.
 */
export const lifecycleFake = (overrides: Partial<RunAuthorityLifecycleDeps> = {}) =>
  createRunAuthorityLifecycle({
    establish: unreached("a decided plan never establishes"),
    reestablish: unreached("no run here re-establishes"),
    brokering: { kind: "unbrokered" },
    capabilityAuthority: {
      forRun: () => {
        throw new Error("an unbrokered run builds no minting handle");
      },
    },
    custody: { delete: async () => ok(undefined) },
    logger: SILENT_LOGGER,
    now: () => epochMsOf(Date.now()),
    ...overrides,
  });
