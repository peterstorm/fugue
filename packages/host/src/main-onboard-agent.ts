#!/usr/bin/env bun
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
 * The live wiring only: the Azure CLI as the token fallback, `fetch` to Graph,
 * a growing wait while Entra replicates. Everything else is in
 * adapters/onboard-agent.ts (runOnboardCommand) and the pure domain modules.
 */

import { randomUUID } from "node:crypto";
import { err, ok, type Result } from "@fuguejs/framework";
import { createGraphOnboardingDirectory } from "./adapters/graph-onboarding-directory.js";
import { runOnboardCommand } from "./adapters/onboard-agent.js";
import { parseEntraPermissionId } from "./domain/entra-guid.js";
import type { EntraPermissionId, EntraTenantId } from "./domain/run-authority-contract.js";

/**
 * The wait before settled read `attempt` (1-based): 5 s × attempt. Six rounds
 * wait 105 s in all; a read Graph throttles or does not answer is retried
 * with the same waits, so a long outage can stretch one agent to minutes.
 */
const SETTLE_STEP_MS = 5_000;
const SETTLE_ATTEMPTS = 6;

/** How long the Azure CLI may take to hand over a token before it is killed. */
const AZURE_CLI_TIMEOUT_MS = 60_000;

/** The environment the Azure CLI needs: its own config, the user's home and path, proxies and CAs. Never the host's secrets. */
const AZURE_CLI_ENV = /^(PATH|HOME|USER|LANG|LC_[A-Z]+|TMPDIR|XDG_[A-Z_]+|AZURE_[A-Z_]+|HTTPS?_PROXY|NO_PROXY|https?_proxy|no_proxy|REQUESTS_CA_BUNDLE|SSL_CERT_(FILE|DIR))$/;

const azureCliEnv = (): Record<string, string> =>
  Object.fromEntries(Object.entries(process.env).flatMap(([key, value]) => (value !== undefined && AZURE_CLI_ENV.test(key) ? [[key, value]] : [])));

/** The Azure CLI's Graph token for `tenant`. Its stdout is the token, so it is never echoed; only stderr's first line is. */
const azureCliToken = async (tenant: EntraTenantId): Promise<Result<string, string>> => {
  const loginHint = `sign in with 'az login --tenant ${tenant}', or set GRAPH_ACCESS_TOKEN`;
  try {
    const proc = Bun.spawn(
      ["az", "account", "get-access-token", "--resource", "https://graph.microsoft.com", "--tenant", tenant, "--query", "accessToken", "-o", "tsv"],
      { stdout: "pipe", stderr: "pipe", env: azureCliEnv() },
    );
    const timer = setTimeout(() => proc.kill(), AZURE_CLI_TIMEOUT_MS);
    const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]).finally(() =>
      clearTimeout(timer),
    );
    const token = stdout.trim();
    if (code === 0 && token !== "") return ok(token);
    const reason = proc.signalCode === null ? (stderr.trim().split("\n")[0] ?? "") : `killed after ${AZURE_CLI_TIMEOUT_MS / 1000} s`;
    return err(`the Azure CLI gave no Graph token (exit ${code}${reason === "" ? "" : `: ${reason}`}); ${loginHint}`);
  } catch (e) {
    return err(`the Azure CLI could not be run (${e instanceof Error ? e.message : String(e)}); ${loginHint}`);
  }
};

/** A fresh scope id: a random GUID, parsed into its brand. */
const newScopeId = (): EntraPermissionId => {
  const id = parseEntraPermissionId(randomUUID());
  if (!id.ok) throw new Error("randomUUID returned no GUID"); // unreachable: randomUUID returns a GUID
  return id.value;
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
    newScopeId,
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
