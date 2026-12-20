/**
 * Why a run's custody is released (CT-3, INV-4), derived from what the
 * run-authority lifecycle observed, never chosen by a caller. A rejected sync
 * body releases as a sync run settled `failed`.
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
