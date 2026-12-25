/** A deployment's identity configuration, and its spelling as host env. */

/** A deployment's identity configuration, described by meaning; `identityDeploymentEnv` spells it as host env. */
export type IdentityDeployment = {
  readonly adminToken: string;
  /** The realm; absent → an unbrokered host (no realm JWT path, no capability brokering). */
  readonly realm?: { readonly issuer: string; readonly audience: string; readonly tokenUrl: string };
  /** DAG id → agent client id (AGENT_CLIENT_MAP). */
  readonly agentClientMap: Readonly<Record<string, string>>;
  /** Agent client id → its realm client credentials (KEYCLOAK_AGENT_CLIENT_CREDENTIALS). */
  readonly agentClientCredentials: Readonly<Record<string, { readonly clientId: string; readonly clientSecret: string }>>;
  /** Agent client id → the `<provider>:<operation>` scopes the realm assigns it (AGENT_CLIENT_SCOPES); absent stays unset. */
  readonly agentClientScopes?: Readonly<Record<string, readonly string[]>>;
  /** The Entra leg; absent → dark. A model left undefined is an unset ENTRA_IDENTITY_MODEL. */
  readonly entra?: {
    readonly tenant: string;
    readonly model?: "agent-id" | "app-registration";
    /** Agent client id → its own Agent ID blueprint's client id (ENTRA_AGENT_BLUEPRINTS). */
    readonly blueprints?: Readonly<Record<string, string>>;
    /** Agent client id → its Entra identity (application) id (ENTRA_AGENT_IDENTITIES). */
    readonly agentIdentities: Readonly<Record<string, string>>;
  } | undefined;
  /** The delegation leg's keys; each one left undefined stays unset. */
  readonly delegation?: {
    readonly custodyKeys?: "generated";
    readonly clients?: readonly string[] | undefined;
    readonly scope?: string | undefined;
  };
};

/** A DELEGATED_CUSTODY_KEYS value: the active kid and one fresh base64 32-byte key. */
export const generatedCustodyKeyring = (): string =>
  JSON.stringify({
    active: "k1",
    keys: { k1: Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64") },
  });

const BASE_HOST_ENV: Readonly<Record<string, string>> = {
  DAGS_REPO_URL: "https://github.com/test/dags.git",
  DAGS_LOCAL_PATH: "/tmp/test-dags",
  REDIS_URL: "redis://localhost:6379",
  PORT: "8080",
  DAGS_POLL_INTERVAL_MS: "60000",
  REDIS_PROBE_INTERVAL_MS: "60000",
  LLM_PROVIDER: "anthropic",
  ANTHROPIC_API_KEY: "test-key",
};

const definedEntries = (record: Readonly<Record<string, string | undefined>>): Record<string, string> =>
  Object.fromEntries(Object.entries(record).filter((entry): entry is [string, string] => entry[1] !== undefined));

/** The host env a deployment is configured by, for the production config parser. */
export const identityDeploymentEnv = (deployment: IdentityDeployment): Record<string, string> =>
  definedEntries({
    ...BASE_HOST_ENV,
    ADMIN_TOKEN: deployment.adminToken,
    REALM_JWT_ISSUER: deployment.realm?.issuer,
    REALM_JWT_AUDIENCE: deployment.realm?.audience,
    KEYCLOAK_TOKEN_URL: deployment.realm?.tokenUrl,
    AGENT_CLIENT_MAP: JSON.stringify(deployment.agentClientMap),
    KEYCLOAK_AGENT_CLIENT_CREDENTIALS: JSON.stringify(deployment.agentClientCredentials),
    AGENT_CLIENT_SCOPES: deployment.agentClientScopes === undefined ? undefined : JSON.stringify(deployment.agentClientScopes),
    ENTRA_TENANT_ID: deployment.entra?.tenant,
    ENTRA_IDENTITY_MODEL: deployment.entra?.model,
    ENTRA_AGENT_BLUEPRINTS: deployment.entra?.blueprints === undefined ? undefined : JSON.stringify(deployment.entra.blueprints),
    ENTRA_AGENT_IDENTITIES: deployment.entra === undefined ? undefined : JSON.stringify(deployment.entra.agentIdentities),
    DELEGATED_CUSTODY_KEYS: deployment.delegation?.custodyKeys === "generated" ? generatedCustodyKeyring() : undefined,
    DELEGATED_CLIENT_APPS: deployment.delegation?.clients?.join(","),
    DELEGATED_SCOPE: deployment.delegation?.scope,
  });
