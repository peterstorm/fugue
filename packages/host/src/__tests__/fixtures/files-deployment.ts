/**
 * The files deployment the manifest rows (handlers/manifest-authority) and the
 * router's manifest rows (handlers/router-delegation-route) publish: one DAG,
 * files-dag, whose one node reads msgraph:files.read (a data-catalog
 * capability the code catalog does not hold), mapped to one agent with its own
 * Entra app in one tenant, under either identity model.
 *
 * The env is spelled by identity-deployment-env.ts's builders and parsed the
 * way the host parses it, so a new required key or a renamed one reaches
 * these rows from the same place; the publication is the one a host booted
 * over that env publishes (brokeringOf over the planned legs and the parsed
 * catalog, and AGENT_CLIENT_MAP).
 */

import { createFetchNode, DAG_INPUT, dagId, defineDagFromArray, gitSha, ok } from "@fuguejs/framework";
import { z } from "zod";
import { canonicalTeam } from "../../domain/auth.js";
import { brokeringOf } from "../../domain/authority-legs.js";
import type { RegisteredDag } from "../../domain/registry.js";
import type { ManifestPublication } from "../../domain/manifest-authority.js";
import { catalogOf, configOf, deploymentEnv, legsOf } from "./identity-deployment-env.js";

declare module "@fuguejs/framework" {
  interface CapabilityRegistry {
    /** The files DAG's one brokered capability; no node here mints it, so its handle is never read. */
    readonly "msgraph:files.read": unknown;
  }
}

export const FILES_ISSUER = "https://kc.example.test/realms/fugue-platform";
export const FILES_TENANT = "3f6c1a52-8d4e-4b7a-9c21-5e0d7f8a9b10";
/** The files agent's own Agent ID blueprint: its delegated audience under agent-id. */
export const FILES_BLUEPRINT = "b1b1b1b1-0000-4000-8000-000000000001";
export const FILES_AGENT = "fugue-agent-files";
/** The agent's own Entra app id: its delegated audience under app-registration. */
export const FILES_AGENT_APP = "a1a1a1a1-0000-4000-8000-000000000002";
export const FILES_DAG = "files-dag";
export const FILES_READ = "msgraph:files.read";
export const MAIL_SEND = "msgraph:mail.send";
export const FILES_SHA = gitSha("a".repeat(40));

/** AGENT_CLIENT_MAP of the deployment: the DAG runs as the agent. */
export const FILES_AGENT_MAP = { [FILES_DAG]: FILES_AGENT };

const IDENTITIES = { [FILES_AGENT]: FILES_AGENT_APP };

/** The deployment mapping the DAG's agent, with a complete Entra leg of each model and no delegation keys. */
export const FILES_DIRECTORY = {
  "agent-id": deploymentEnv({
    agentClientMap: FILES_AGENT_MAP,
    entra: { tenant: FILES_TENANT, model: "agent-id", blueprints: { [FILES_AGENT]: FILES_BLUEPRINT }, agentIdentities: IDENTITIES },
  }),
  "app-registration": deploymentEnv({
    agentClientMap: FILES_AGENT_MAP,
    entra: { tenant: FILES_TENANT, model: "app-registration", agentIdentities: IDENTITIES },
  }),
} as const;

/** The permissions msgraph:files.read requests on the user's behalf (ADR-0106), as the manifest publishes them. */
export const FILES_READ_PERMISSIONS = ["Files.Read"] as const;

/** The data catalog: msgraph:files.read delegated (FILES_READ_PERMISSIONS), msgraph:mail.send app-only. */
export const FILES_CATALOG = {
  [FILES_READ]: { authority: "delegated", resource: "graph", permissions: FILES_READ_PERMISSIONS },
  [MAIL_SEND]: { authority: "app", resource: "graph" },
} as const;

/** The publication a host booted over `env` publishes: brokered over the files catalog unless the realm issuer is unset. */
export const filesPublicationOf = (
  env: Readonly<Record<string, string>>,
  { realmIssuer }: { readonly realmIssuer: string | undefined } = { realmIssuer: FILES_ISSUER },
): ManifestPublication => ({
  brokering: brokeringOf(realmIssuer, legsOf(env, realmIssuer), catalogOf(FILES_CATALOG)),
  agentClientMap: configOf(env).AGENT_CLIENT_MAP,
});

/** The files DAG: one fetch node, `read`, requiring msgraph:files.read and http. */
export const filesDag = () =>
  defineDagFromArray({
    id: FILES_DAG,
    nodes: [
      createFetchNode({
        id: "read",
        inputSchema: z.object({ path: z.string() }),
        outputSchema: z.object({ bytes: z.number() }),
        requires: [FILES_READ, "http"] as const,
        fetch: async () => ok({ bytes: 1 }),
      }),
    ],
    edges: [{ from: DAG_INPUT, to: "read" }],
    outputNodeId: "read",
  });

/** The files DAG as the registry holds it, owned by team eng, served at `route` (its run route by default). */
export const registeredFilesDag = (route = `/dags/${FILES_DAG}/run`): RegisteredDag => ({
  id: dagId(FILES_DAG),
  team: canonicalTeam("eng"),
  route,
  dag: filesDag(),
  inputSchema: z.object({ path: z.string() }),
  config: { timeout: 30_000, maxConcurrency: 2, cacheTtlMs: 60_000, checkpointTtlMs: 60_000 },
  meta: { description: "reads files", version: "1.0.0" },
  loadedAt: 1000,
  sha: FILES_SHA,
  status: { kind: "healthy" },
  prompts: new Map(),
  modulePath: `/tmp/dags/eng/${FILES_DAG}/dag.ts`,
});
