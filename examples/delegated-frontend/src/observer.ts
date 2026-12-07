/**
 * The live check's observations as it collects them (verify-frontend.ts): the
 * phase the check is in, and what the page's event handlers saw, each tagged
 * with that phase. The one piece of state the check keeps; `snapshot` hands
 * verdictOf an immutable copy.
 */

import type { Observations, Phase } from "./verdict.js";

export type Observer = {
  /** The phase the check is in now. */
  readonly phase: () => Phase;
  readonly enter: (phase: Phase) => void;
  /** A committed top-level navigation away from the app, to `host`. */
  readonly visited: (host: string) => void;
  /** A sign-in step the employee answered. */
  readonly prompted: (prompt: string) => void;
  /** A top-level request to Entra. */
  readonly trippedToEntra: () => void;
  /** Everything seen so far, with how the runs ended. */
  readonly snapshot: (outcome: Observations["outcome"]) => Observations;
};

/** An observer starting at sign-in, having seen nothing. */
export const createObserver = (): Observer => {
  let current: Phase = "sign-in";
  const visits: Observations["visits"][number][] = [];
  const prompts: Observations["prompts"][number][] = [];
  const roundTrips: Phase[] = [];
  return {
    phase: () => current,
    enter: (phase) => {
      current = phase;
    },
    visited: (host) => {
      visits.push({ phase: current, host });
    },
    prompted: (prompt) => {
      prompts.push({ phase: current, prompt });
    },
    trippedToEntra: () => {
      roundTrips.push(current);
    },
    snapshot: (outcome) => ({ visits: [...visits], prompts: [...prompts], roundTrips: [...roundTrips], outcome }),
  };
};
