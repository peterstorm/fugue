/**
 * Tests for the host config's pure cross-field checks (domain/config.ts), each
 * called directly on the fields it reads: every issue is pinned to the field
 * it is reported at and its exact message, and the composed schema is pinned
 * to report the checks' issues in HOST_CONFIG_CHECKS order. The schema-level
 * behaviour of the same rules is covered in config.test.ts and
 * config-security.test.ts; these pin the checks themselves, and are the one
 * home of the direct cases for the four checks below (config-security.test.ts
 * pins the other checks directly).
 */

import { describe, expect, it } from "bun:test";
import {
  botTransportIssues,
  documentsAdapterIssues,
  parseHostConfig,
  realmIssuerIssues,
  workerModeIssues,
  type ConfigIssue,
} from "../config.js";

const CREDENTIALS = { "fugue-agent-mail": { clientId: "fugue-agent-mail", clientSecret: "s3cret" } };

const REALM_HTTP_ISSUER: ConfigIssue = {
  field: "REALM_JWT_ISSUER",
  message:
    "must be an https:// URL when KEYCLOAK_AGENT_CLIENT_CREDENTIALS is set and KEYCLOAK_TOKEN_URL is unset (the agent client secret is POSTed to the token URL derived from this issuer)",
};
const REALM_JWKS_ALONE: ConfigIssue = {
  field: "REALM_JWKS_URL",
  message:
    "REALM_JWKS_URL requires REALM_JWT_ISSUER (the JWKS override only takes effect when the realm JWT path is enabled by the issuer)",
};

describe("realmIssuerIssues", () => {
  it.each([
    ["an https issuer with agent credentials", { KEYCLOAK_AGENT_CLIENT_CREDENTIALS: CREDENTIALS, KEYCLOAK_TOKEN_URL: undefined, REALM_JWT_ISSUER: "https://kc/realms/r", REALM_JWKS_URL: undefined }, []],
    ["an http issuer with no agent credentials (JWKS only)", { KEYCLOAK_AGENT_CLIENT_CREDENTIALS: {}, KEYCLOAK_TOKEN_URL: undefined, REALM_JWT_ISSUER: "http://kc/realms/r", REALM_JWKS_URL: undefined }, []],
    ["an http issuer with an explicit token URL", { KEYCLOAK_AGENT_CLIENT_CREDENTIALS: CREDENTIALS, KEYCLOAK_TOKEN_URL: "https://kc/token", REALM_JWT_ISSUER: "http://kc/realms/r", REALM_JWKS_URL: undefined }, []],
    ["an http issuer the agent secret's token URL derives from", { KEYCLOAK_AGENT_CLIENT_CREDENTIALS: CREDENTIALS, KEYCLOAK_TOKEN_URL: undefined, REALM_JWT_ISSUER: "http://kc/realms/r", REALM_JWKS_URL: undefined }, [REALM_HTTP_ISSUER]],
    ["a JWKS override with no issuer", { KEYCLOAK_AGENT_CLIENT_CREDENTIALS: {}, KEYCLOAK_TOKEN_URL: undefined, REALM_JWT_ISSUER: undefined, REALM_JWKS_URL: "https://kc/certs" }, [REALM_JWKS_ALONE]],
    ["an issuer with a JWKS override", { KEYCLOAK_AGENT_CLIENT_CREDENTIALS: {}, KEYCLOAK_TOKEN_URL: undefined, REALM_JWT_ISSUER: "https://kc/realms/r", REALM_JWKS_URL: "https://kc/certs" }, []],
    ["agent credentials with no issuer (no realm JWT path, no derived token URL)", { KEYCLOAK_AGENT_CLIENT_CREDENTIALS: CREDENTIALS, KEYCLOAK_TOKEN_URL: undefined, REALM_JWT_ISSUER: undefined, REALM_JWKS_URL: undefined }, []],
  ] as const)("%s", (_case, fields, issues) => {
    expect(realmIssuerIssues(fields)).toEqual(issues);
  });
});

describe("workerModeIssues", () => {
  const PAIRED = "TENANT_ID and FUGUE_SECRETS_REF must be set together (worker mode requires both: the bound tenant and where to resolve its secrets)";
  it.each([
    ["neither set (the single-tenant process)", { TENANT_ID: undefined, FUGUE_SECRETS_REF: undefined }, []],
    ["both set (worker mode)", { TENANT_ID: "acme", FUGUE_SECRETS_REF: "/run/secrets/acme.env" }, []],
    ["a tenant with no secrets reference", { TENANT_ID: "acme", FUGUE_SECRETS_REF: undefined }, [{ field: "FUGUE_SECRETS_REF", message: PAIRED }]],
    ["a secrets reference with no tenant", { TENANT_ID: undefined, FUGUE_SECRETS_REF: "/run/secrets/acme.env" }, [{ field: "TENANT_ID", message: PAIRED }]],
  ] as const)("%s", (_case, fields, issues) => {
    expect(workerModeIssues(fields)).toEqual(issues);
  });
});

describe("botTransportIssues", () => {
  const MISSING = { field: "BOT_APP_PASSWORD", message: "Required when BOT_APP_ID is set" } as const;
  it.each([
    ["no bot transport", { BOT_APP_ID: undefined, BOT_APP_PASSWORD: undefined }, []],
    ["the app id and password", { BOT_APP_ID: "bot", BOT_APP_PASSWORD: "pw" }, []],
    ["an app id with no password", { BOT_APP_ID: "bot", BOT_APP_PASSWORD: undefined }, [MISSING]],
    ["an app id with a blank password", { BOT_APP_ID: "bot", BOT_APP_PASSWORD: "" }, [MISSING]],
    ["a password with no app id", { BOT_APP_ID: undefined, BOT_APP_PASSWORD: "pw" }, []],
  ] as const)("%s", (_case, fields, issues) => {
    expect(botTransportIssues(fields)).toEqual(issues);
  });
});

describe("documentsAdapterIssues", () => {
  const NONE = { DOCUMENTS_FS_ROOT: undefined, MSGRAPH_TENANT_ID: undefined, MSGRAPH_CLIENT_ID: undefined, MSGRAPH_CLIENT_SECRET: undefined };
  const GRAPH = { MSGRAPH_TENANT_ID: "t", MSGRAPH_CLIENT_ID: "c", MSGRAPH_CLIENT_SECRET: "s" };
  const GRAPH_MISSING = {
    field: "MSGRAPH_TENANT_ID",
    message: "MSGRAPH_TENANT_ID, MSGRAPH_CLIENT_ID, and MSGRAPH_CLIENT_SECRET required when DOCUMENTS_ADAPTER is 'ms-graph'",
  } as const;
  it.each([
    ["no adapter", { ...NONE, DOCUMENTS_ADAPTER: undefined }, []],
    ["fs with its root", { ...NONE, DOCUMENTS_ADAPTER: "fs", DOCUMENTS_FS_ROOT: "/docs" }, []],
    ["fs with no root", { ...NONE, DOCUMENTS_ADAPTER: "fs" }, [{ field: "DOCUMENTS_FS_ROOT", message: "Required when DOCUMENTS_ADAPTER is 'fs'" }]],
    ["ms-graph with every credential", { ...NONE, ...GRAPH, DOCUMENTS_ADAPTER: "ms-graph" }, []],
    ["ms-graph with no client secret", { ...NONE, ...GRAPH, MSGRAPH_CLIENT_SECRET: undefined, DOCUMENTS_ADAPTER: "ms-graph" }, [GRAPH_MISSING]],
    ["ms-graph with no client id", { ...NONE, ...GRAPH, MSGRAPH_CLIENT_ID: undefined, DOCUMENTS_ADAPTER: "ms-graph" }, [GRAPH_MISSING]],
    ["ms-graph with no tenant", { ...NONE, ...GRAPH, MSGRAPH_TENANT_ID: undefined, DOCUMENTS_ADAPTER: "ms-graph" }, [GRAPH_MISSING]],
  ] as const)("%s", (_case, fields, issues) => {
    expect(documentsAdapterIssues(fields)).toEqual(issues);
  });
});

describe("HostConfigSchema — the checks' issues in HOST_CONFIG_CHECKS order", () => {
  it("reports one issue per broken check, in the checks' stated order, each at its field", () => {
    const parsed = parseHostConfig({
      DAGS_REPO_URL: "https://example.com/dags.git",
      REDIS_URL: "redis://localhost:6379",
      ADMIN_TOKEN: "0123456789abcdef-admin-token",
      // One break per check, listed in the REVERSE of HOST_CONFIG_CHECKS order,
      // so the env's own key order cannot stand in for the checks' order.
      TENANT_ID: "acme",
      REALM_JWKS_URL: "https://kc/certs",
      BOT_APP_ID: "bot",
      CDRATOR_CLIENT_ID: "client",
      ORACLE_CONNECT_STRING: "db:1521/P",
      ORACLE_USER: "u",
      ORACLE_PASSWORD: "p",
      ORACLE_POOL_MIN: "5",
      ORACLE_POOL_MAX: "2",
      CDRATOR_URL: "https://rator/rest",
      CDRATOR_AUTH_URL: "https://rator/auth",
      CDRATOR_USERNAME: "op",
      CDRATOR_PASSWORD: "pw",
      MSGRAPH_TOKEN_URL: "http://login/token",
      DOCUMENTS_ADAPTER: "fs",
      LLM_PROVIDER: "openai",
    });
    if (parsed.ok || parsed.error.kind !== "config-invalid") throw new Error("expected the config to be refused");
    const fields = parsed.error.message.split("; ").map((issue) => issue.slice(0, issue.indexOf(":")));
    expect(fields).toEqual([
      "OPENAI_API_KEY",
      "DOCUMENTS_FS_ROOT",
      "MSGRAPH_TOKEN_URL",
      "CDRATOR_BRAND_KEY",
      "ORACLE_POOL_MIN",
      "CDRATOR_CLIENT_SECRET",
      "BOT_APP_PASSWORD",
      "REALM_JWKS_URL",
      "FUGUE_SECRETS_REF",
    ]);
  });
});
