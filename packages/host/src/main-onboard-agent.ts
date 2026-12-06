/**
 * @fuguejs/host — `fugue-onboard-agent` (ADR-0109): the one admin step that
 * makes Entra hold exactly what this host's configuration delegates for an
 * agent client. Run it with the host's environment:
 *
 *   fugue-onboard-agent --agent <client-id>            # check: report what differs
 *   fugue-onboard-agent --agent <client-id> --apply    # make Entra agree, then verify
 *
 * The live wiring only: the Azure CLI as the token fallback, `fetch` to Graph,
 * a growing wait while Entra replicates. Everything else is in
 * adapters/onboard-agent.ts (runOnboardCommand) and the pure domain modules.
 */

import { randomUUID } from "node:crypto";
import { err, ok, type Result } from "@fuguejs/framework";
import { createGraphOnboardingDirectory } from "./adapters/graph-onboarding-directory.js";
import { runOnboardCommand } from "./adapters/onboard-agent.js";
import type { EntraTenantId } from "./domain/run-authority-contract.js";

/** Seconds to wait before retry or re-read `attempt`: 5, 10, 15, … (about two minutes over six attempts). */
const SETTLE_STEP_MS = 5_000;
const SETTLE_ATTEMPTS = 6;

/** The Azure CLI's Graph token for `tenant`. Its stdout is the token, so it is never echoed; only stderr is. */
const azureCliToken = async (tenant: EntraTenantId): Promise<Result<string, string>> => {
  const loginHint = `sign in with 'az login --tenant ${tenant}', or set GRAPH_ACCESS_TOKEN`;
  try {
    const proc = Bun.spawn(
      ["az", "account", "get-access-token", "--resource", "https://graph.microsoft.com", "--tenant", tenant, "--query", "accessToken", "-o", "tsv"],
      { stdout: "pipe", stderr: "pipe" },
    );
    const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    const token = stdout.trim();
    if (code === 0 && token !== "") return ok(token);
    const reason = stderr.trim().split("\n")[0] ?? "";
    return err(`the Azure CLI gave no Graph token (exit ${code}${reason === "" ? "" : `: ${reason}`}); ${loginHint}`);
  } catch (e) {
    return err(`the Azure CLI could not be run (${e instanceof Error ? e.message : String(e)}); ${loginHint}`);
  }
};

const main = async (): Promise<number> =>
  runOnboardCommand({
    env: process.env,
    argv: process.argv.slice(2),
    // The report is the command's output: stdout, a line at a time.
    out: (line) => void process.stdout.write(`${line}\n`),
    err: (line) => console.error(line),
    azureCliToken,
    directoryFor: (token) => createGraphOnboardingDirectory({ token }),
    newScopeId: randomUUID,
    settle: (attempt) => new Promise((resolve) => setTimeout(resolve, SETTLE_STEP_MS * attempt)),
    settleAttempts: SETTLE_ATTEMPTS,
  });

main().then(
  (code) => process.exit(code),
  (e: unknown) => {
    console.error("fugue-onboard-agent: unexpected failure:", e instanceof Error ? e.message : String(e));
    process.exit(1);
  },
);
