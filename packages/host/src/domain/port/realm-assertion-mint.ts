/**
 * RealmAssertionMint — the port through which the mint path obtains an agent's
 * federation assertion for one capability (AD-4, AD-11).
 *
 * The type is declared once, in the CT-2 contract, and named here so adapters
 * implement the port from the domain's port directory and never from the
 * contract's internals. Two adapters, selected together with the Entra
 * authority by the wiring from the one dark-leg decision:
 *
 *   - adapters/realm-assertion-mint-http.ts      both legs wired: client_credentials
 *     with scope "entra-exchange <capability>", no audience; non-2xx through
 *     classifyTokenEndpointError; the 2xx assertion through inspectFederatedAssertion
 *   - adapters/unwired-mint-path.ts              either leg dark: unconfigured{why: absent}
 *     naming the missing keys, zero egress, built with the dark Entra
 *     authority and identity resolver by one createUnwiredMintPath
 *
 * Every outcome is an AppAcquisitionFault, so no re-authorization fault is
 * representable on the realm mint.
 */

export type { RealmAssertionMint } from "../capability-authority-contract.js";
