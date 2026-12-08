/**
 * Why a run's custody is released (CT-3, INV-4), derived from what the
 * run-authority lifecycle observed and never chosen by a caller. Pure and
 * total over RunBracketEnding:
 *
 *   - a settled sync run keeps its outcome; a rejected sync body releases as a
 *     sync run settled `failed`, so the two are one cause
 *   - an ended HITL run keeps its outcome
 *   - an abandoned establishment keeps its path and its step
 */

import { match } from "ts-pattern";
import type { CustodyReleaseCause, RunBracketEnding } from "./delegated-custody-contract.js";

export const releaseCauseOf = (ending: RunBracketEnding): CustodyReleaseCause =>
  match(ending)
    .returnType<CustodyReleaseCause>()
    .with({ kind: "sync-settled" }, ({ ending: { outcome } }) => ({ kind: "sync-ended", outcome }))
    .with({ kind: "sync-rejected" }, () => ({ kind: "sync-ended", outcome: "failed" }))
    .with({ kind: "hitl-ended" }, ({ ending: { outcome } }) => ({ kind: "hitl-ended", outcome }))
    .with({ kind: "abandoned", path: "sync" }, ({ path, step }) => ({ kind: "establishment-abandoned", path, step }))
    .with({ kind: "abandoned", path: "hitl" }, ({ path, step }) => ({ kind: "establishment-abandoned", path, step }))
    .exhaustive();
