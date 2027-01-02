#!/usr/bin/env -S bun --no-env-file
/**
 * @fuguejs/host — `fugue-onboard-agent` (ADR-0109): the one admin step that
 * makes Entra hold exactly what this host's configuration delegates for an
 * agent client. Run it with the host's environment:
 *
 *   fugue-onboard-agent --agent <client-id>            # check: report what differs
 *   fugue-onboard-agent --agent <client-id> --apply    # make Entra agree, then verify
 *
 * (`bun packages/host/src/main-onboard-agent.ts …` from a checkout or the image.)
 *
 * The binary only: it runs the command with the code catalog and exits with
 * its code. The wiring is onboard-agent-wiring.ts (runFugueOnboardAgent), which
 * an embedder with its own catalog calls instead.
 */

import { envFileGuardFailure } from "./entrypoint-wiring.js";
import { runFugueOnboardAgent } from "./onboard-agent-wiring.js";

const envGuard = envFileGuardFailure();
if (envGuard !== undefined) {
  console.error(`fugue-onboard-agent: ${envGuard}`);
  process.exit(1);
}

runFugueOnboardAgent().then(
  (code) => process.exit(code),
  (e: unknown) => {
    console.error("fugue-onboard-agent: unexpected failure:", e instanceof Error ? e.message : String(e));
    process.exit(1);
  },
);
