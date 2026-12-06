/**
 * @fuguejs/host — the live wiring of `fugue-onboard-agent` (ADR-0109): the
 * Azure CLI as the token fallback, `fetch` to Graph, the clock, and a growing
 * wait while Entra replicates. Everything else is in adapters/onboard-agent.ts
 * (runOnboardCommand) and the pure domain modules.
 *
 * `runFugueOnboardAgent` is the command as a function, exported from the
 * package: an embedder that boots its host with its own capability catalog
 * (`createHost({ capabilityCatalog })`) onboards for that same catalog with
 *
 *   process.exit(await runFugueOnboardAgent({ catalog: myCatalog }));
 *
 * No side effects on import; main-onboard-agent.ts is the binary.
 */

import { randomUUID } from "node:crypto";
import { err, ok, type Result } from "@fuguejs/framework";
import { createGraphOnboardingDirectory } from "./adapters/graph-onboarding-directory.js";
import { runOnboardCommand } from "./adapters/onboard-agent.js";
import { parseEntraPermissionId } from "./domain/entra-guid.js";
import type { AzureCliFault } from "./domain/onboard-agent-command.js";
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

/**
 * The variables the Azure CLI needs: the user's home, path and locale, its own
 * config and extension directories, proxies and CAs. Named one by one, so no
 * other variable of the host's environment (its secrets) reaches it.
 */
const AZURE_CLI_ENV = /^(PATH|HOME|USER|LANG|LC_[A-Z]+|TMPDIR|XDG_[A-Z_]+|AZURE_CONFIG_DIR|AZURE_EXTENSION_DIR|HTTPS?_PROXY|NO_PROXY|https?_proxy|no_proxy|REQUESTS_CA_BUNDLE|SSL_CERT_(FILE|DIR))$/;

/** The part of `env` the Azure CLI is given. */
export const azureCliEnv = (env: Readonly<Record<string, string | undefined>>): Record<string, string> =>
  Object.fromEntries(Object.entries(env).flatMap(([key, value]) => (value !== undefined && AZURE_CLI_ENV.test(key) ? [[key, value]] : [])));

/**
 * The Azure CLI's Graph token for `tenant`, run with the part of `env` it
 * needs. Its stdout is the token, so it is never echoed; only stderr's first
 * line is. The deadline bounds the wait itself: a process the kill does not
 * reach (a grandchild holding the pipes) is abandoned, not awaited.
 */
const azureCliTokenWith =
  (env: Readonly<Record<string, string | undefined>>) =>
  async (tenant: EntraTenantId): Promise<Result<string, AzureCliFault>> => {
    try {
      const proc = Bun.spawn(
        ["az", "account", "get-access-token", "--resource", "https://graph.microsoft.com", "--tenant", tenant, "--query", "accessToken", "-o", "tsv"],
        { stdout: "pipe", stderr: "pipe", env: azureCliEnv(env) },
      );
      let timer: ReturnType<typeof setTimeout> | undefined;
      const deadline = new Promise<"timed-out">((resolve) => {
        timer = setTimeout(() => resolve("timed-out"), AZURE_CLI_TIMEOUT_MS);
      });
      const answered = Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
      answered.catch(() => {}); // abandoned after the deadline: a later stream error must not surface unhandled
      const result = await Promise.race([answered, deadline]).finally(() => clearTimeout(timer));
      if (result === "timed-out") {
        proc.kill();
        return err({ kind: "cli-timed-out", afterSeconds: AZURE_CLI_TIMEOUT_MS / 1000 });
      }
      const [stdout, stderr, code] = result;
      const token = stdout.trim();
      if (code === 0 && token !== "") return ok(token);
      return err({ kind: "cli-failed", exitCode: code, reason: stderr.trim().split("\n")[0] ?? "" });
    } catch (e) {
      return err({ kind: "cli-unrunnable", why: e instanceof Error ? e.message : String(e) });
    }
  };

/** A fresh scope id: a random GUID, parsed into its brand. */
const newScopeId = (): EntraPermissionId => {
  const id = parseEntraPermissionId(randomUUID());
  if (!id.ok) throw new Error("randomUUID returned no GUID"); // unreachable: randomUUID returns a GUID
  return id.value;
};

/** What a caller may set; every other input is the process's own. */
export type FugueOnboardAgentOptions = {
  /** The capability catalog the host boots with (`createHost({ capabilityCatalog })`); the code catalog when unset. */
  readonly catalog?: unknown;
  readonly argv?: readonly string[];
  /** The host's environment, and the Azure CLI's (only the variables it needs); process.env when unset. */
  readonly env?: Record<string, string | undefined>;
};

/** Run `fugue-onboard-agent`, reporting on stdout and stderr. Answers the exit code; never exits the process. */
export const runFugueOnboardAgent = (options: FugueOnboardAgentOptions = {}): Promise<0 | 1 | 2 | 3> => {
  const env = options.env ?? process.env;
  return runOnboardCommand({
    env,
    argv: options.argv ?? process.argv.slice(2),
    // The report is the command's output: stdout, a line at a time.
    out: (line) => void process.stdout.write(`${line}\n`),
    err: (line) => void process.stderr.write(`${line}\n`),
    azureCliToken: azureCliTokenWith(env),
    directoryFor: (token) => createGraphOnboardingDirectory({ token }),
    now: () => new Date(),
    newScopeId,
    settle: (attempt) => new Promise((resolve) => setTimeout(resolve, SETTLE_STEP_MS * attempt)),
    settleAttempts: SETTLE_ATTEMPTS,
    ...(options.catalog === undefined ? {} : { catalog: options.catalog }),
  });
};
