/**
 * The Entra directory agent onboarding reads and writes (ADR-0109): what Entra
 * holds for one target, and one change at a time. The production adapter is
 * Microsoft Graph (adapters/graph-onboarding-directory.ts); the tests use an
 * in-memory directory that applies each change as Entra would.
 *
 * Neither method throws: a refused or unanswered call is a DirectoryFault
 * naming the operation, never a token or a credential.
 */

import type { Result } from "@fuguejs/framework";
import type { ObservedDirectory, OnboardingChange, OnboardingTarget } from "../agent-onboarding.js";

/**
 * Why a directory read or write did not happen:
 *   - `refused`: Graph answered with an error status, its code and message as given;
 *   - `unreadable`: Graph answered 2xx with a body this host cannot read;
 *   - `unreachable`: no answer (a transport fault or a timeout), so a write may or may not have landed.
 */
export type DirectoryFault =
  | {
      readonly kind: "refused";
      readonly operation: string;
      readonly status: number;
      readonly code: string | undefined;
      readonly message: string | undefined;
    }
  | { readonly kind: "unreadable"; readonly operation: string; readonly why: string }
  | { readonly kind: "unreachable"; readonly operation: string; readonly why: string };

export type EntraOnboardingDirectory = {
  /** What Entra holds for the target. */
  readonly observe: (target: OnboardingTarget) => Promise<Result<ObservedDirectory, DirectoryFault>>;
  /** One change, written. */
  readonly apply: (target: OnboardingTarget, change: OnboardingChange) => Promise<Result<void, DirectoryFault>>;
};
