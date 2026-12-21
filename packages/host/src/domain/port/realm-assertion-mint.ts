/**
 * RealmAssertionMint — the port through which the mint path obtains an agent's
 * federation assertion for one capability (AD-4, AD-11).
 *
 * Declared in the CT-2 contract. Two adapters: realm-assertion-mint-http.ts
 * (both legs wired: client_credentials with scope "entra-exchange <capability>",
 * no audience) and unwired-mint-path.ts (either leg dark, zero egress). Every
 * outcome is an AppAcquisitionFault, so no re-authorization fault is
 * representable on the realm mint.
 */

export type { RealmAssertionMint } from "../capability-authority-contract.js";
