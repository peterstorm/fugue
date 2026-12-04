/**
 * The Entra agent authority port (AD-3, AD-11): turns an agent's federated
 * assertion into a resource credential under the agent's own Entra identity,
 * app-only or on behalf of the run's initiator, for exactly one identity model.
 *
 *   - acquireApp: the app credential; only AppAcquisitionFault is representable.
 *   - establishDelegation: one on-behalf-of exchange with offline_access; a 2xx
 *     without a refresh credential is unconfigured{offline_access, rejected} (D8 a).
 *   - redeemDelegation: a refresh through the agent identity; a refresh
 *     credential in the response is dropped unread (write-once custody, D1).
 *
 * No implementation ever presents a client secret or a certificate (FR-012),
 * and none answers a failed delegation with app authority (FR-010).
 *
 * CT-2 declares the port and its result types once
 * (capability-authority-contract.ts); this module names the port and restates
 * nothing.
 */

export type { EntraAgentAuthority } from "../capability-authority-contract.js";
