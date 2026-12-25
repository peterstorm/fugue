/** SharedInfra over the in-memory Redis and the capturing sinks. */

import type { CapabilityHandle, Tracer } from "@fuguejs/framework";
import type { LogPort, RedisPort, SharedInfra } from "../../../ports.js";
import { fakeInfra } from "../../fixtures/host-boot-fakes.js";

/**
 * The capabilities the acceptance DAGs pass through rather than have brokered:
 * the built-in `http`, a `crm` operation outside every brokered namespace, and
 * `msgraph:mail.send` on an unbrokered host. A run checks at its start that
 * each one resolves to a static client, so the host wires one per name.
 */
const PASS_THROUGH_CAPABILITIES: readonly string[] = ["http", "crm:accounts.read", "msgraph:mail.send"];

/**
 * A static client that answers nothing: it satisfies the run-start capability
 * check for a requirement whose node never calls it. Capability names are an
 * open registry keyed by string (ADR-0051), so the handle is typed by the cast.
 */
const inertCapability = (name: string): CapabilityHandle => ({ name, client: {} }) as unknown as CapabilityHandle;

/**
 * SharedInfra over the in-memory Redis, logging and tracing into the capturing
 * sinks, with an inert static client for each pass-through capability.
 */
export const createSharedInfra = (deps: {
  readonly redis: RedisPort;
  readonly logger: LogPort;
  readonly tracer: Tracer;
}): SharedInfra => ({
  ...fakeInfra(deps.redis),
  logger: deps.logger,
  tracer: deps.tracer,
  capabilities: PASS_THROUGH_CAPABILITIES.map(inertCapability),
});
