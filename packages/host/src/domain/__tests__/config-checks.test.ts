/**
 * Tests for the host config's pure cross-field checks (domain/config.ts), each
 * called directly on the fields it reads: every issue is pinned to the field
 * it is reported at and its exact message, and the composed schema is pinned
 * to report the checks' issues in HOST_CONFIG_CHECKS order. The schema-level
 * behaviour of the same rules is covered in config.test.ts and
 * config-security.test.ts; these pin the checks themselves, and are the one
 * home of the direct cases for the checks below (config-security.test.ts
 * pins the other checks directly).
 */

import { describe, expect, it } from "bun:test";
import {
  approverSourceIssues,
  botTransportIssues,
  documentsAdapterIssues,
  parseHostConfig,
  parseSupervisorConfig,
  realmIssuerIssues,
  reviewPageIssues,
  workerModeIssues,
  type ConfigIssue,
} from "../config.js";
import { parseApproverGroups } from "../approver-groups.js";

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

const ONE_TENANT: ConfigIssue = {
  field: "REVIEW_PAGE_CLIENT_ID",
  message: "the review page works on a single-tenant host only: a multi-tenant host routes no signed-in user to a tenant (ADR-0124)",
};

describe("reviewPageIssues (ADR-0124)", () => {
  const ISSUER = "https://kc.example/realms/r";
  const BASE = "https://fugue.example";
  const insecure = (field: "REALM_JWT_ISSUER" | "HITL_APPROVAL_BASE_URL"): ConfigIssue => ({
    field,
    message: "must be an https:// URL (or http on localhost) with no query or fragment when REVIEW_PAGE_CLIENT_ID is set",
  });
  const missing = (field: "REALM_JWT_ISSUER" | "HITL_APPROVAL_BASE_URL"): ConfigIssue => ({ field, message: "Required when REVIEW_PAGE_CLIENT_ID is set" });
  it.each([
    ["no page, whatever else is set", { TENANT_ID: undefined, REVIEW_PAGE_CLIENT_ID: undefined, REALM_JWT_ISSUER: "http://kc/realms/r", HITL_APPROVAL_BASE_URL: undefined }, []],
    ["a page over https", { TENANT_ID: undefined, REVIEW_PAGE_CLIENT_ID: "page", REALM_JWT_ISSUER: ISSUER, HITL_APPROVAL_BASE_URL: BASE }, []],
    ["a page on loopback", { TENANT_ID: undefined, REVIEW_PAGE_CLIENT_ID: "page", REALM_JWT_ISSUER: "http://127.0.0.1:8180/realms/r", HITL_APPROVAL_BASE_URL: "http://localhost:3000" }, []],
    ["a page with neither realm nor address", { TENANT_ID: undefined, REVIEW_PAGE_CLIENT_ID: "page", REALM_JWT_ISSUER: undefined, HITL_APPROVAL_BASE_URL: undefined }, [missing("REALM_JWT_ISSUER"), missing("HITL_APPROVAL_BASE_URL")]],
    ["a realm in clear", { TENANT_ID: undefined, REVIEW_PAGE_CLIENT_ID: "page", REALM_JWT_ISSUER: "http://kc.example/realms/r", HITL_APPROVAL_BASE_URL: BASE }, [insecure("REALM_JWT_ISSUER")]],
    ["an address in clear, named to look local", { TENANT_ID: undefined, REVIEW_PAGE_CLIENT_ID: "page", REALM_JWT_ISSUER: ISSUER, HITL_APPROVAL_BASE_URL: "http://localhost.example" }, [insecure("HITL_APPROVAL_BASE_URL")]],
    ["an address with a query", { TENANT_ID: undefined, REVIEW_PAGE_CLIENT_ID: "page", REALM_JWT_ISSUER: ISSUER, HITL_APPROVAL_BASE_URL: `${BASE}/?x=1` }, [insecure("HITL_APPROVAL_BASE_URL")]],
    ["a realm with a fragment", { TENANT_ID: undefined, REVIEW_PAGE_CLIENT_ID: "page", REALM_JWT_ISSUER: `${ISSUER}#`, HITL_APPROVAL_BASE_URL: BASE }, [insecure("REALM_JWT_ISSUER")]],
    ["a page on a tenant's worker", { TENANT_ID: "acme", REVIEW_PAGE_CLIENT_ID: "page", REALM_JWT_ISSUER: ISSUER, HITL_APPROVAL_BASE_URL: BASE }, [ONE_TENANT]],
    ["a tenant's worker with no page", { TENANT_ID: "acme", REVIEW_PAGE_CLIENT_ID: undefined, REALM_JWT_ISSUER: ISSUER, HITL_APPROVAL_BASE_URL: BASE }, []],
  ] as const)("%s", (_case, fields, issues) => {
    expect(reviewPageIssues(fields)).toEqual(issues);
  });
});

describe("parseSupervisorConfig (ADR-0124)", () => {
  const ENV = { DAGS_REPO_URL: "https://example.com/dags.git", REDIS_URL: "redis://localhost:6379", ADMIN_TOKEN: "0123456789abcdef-admin-token", LLM_PROVIDER: "openai", OPENAI_API_KEY: "sk-test" };
  const PAGE = { REVIEW_PAGE_CLIENT_ID: "page", REALM_JWT_ISSUER: "https://kc.example/realms/r", HITL_APPROVAL_BASE_URL: "https://fugue.example" };

  it("refuses the review page, which the host's own config accepts: the supervisor would refuse its every request", () => {
    expect(parseHostConfig({ ...ENV, ...PAGE }).ok).toBe(true);
    expect(parseSupervisorConfig({ ...ENV, ...PAGE })).toEqual({ ok: false, error: { kind: "config-invalid", message: `${ONE_TENANT.field}: ${ONE_TENANT.message}` } });
  });

  it("is the host's config otherwise, refusals included", () => {
    expect(parseSupervisorConfig(ENV)).toEqual(parseHostConfig(ENV));
    expect(parseSupervisorConfig({})).toEqual(parseHostConfig({}));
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

describe("approverSourceIssues (ADR-0128)", () => {
  const group = parseApproverGroups({ "aaaaaaaa-0000-4000-8000-00000000000a": ["sales"] });
  if (!group.ok) throw new Error(group.error);
  const LIST = { "11111111-1111-1111-1111-111111111111": ["sales"] };
  const TENANT_URL = "https://login.microsoftonline.com/3f2504e0-4f89-41d3-9a0c-0305e82c3301/oauth2/v2.0/token";
  const BY_LIST = { HITL_APPROVER_GROUPS: undefined, HITL_APPROVER_TEAMS: LIST, BOT_APP_ID: "bot", BOT_TOKEN_URL: undefined };
  const BY_GROUP = { HITL_APPROVER_GROUPS: group.value, HITL_APPROVER_TEAMS: {}, BOT_APP_ID: "bot", BOT_TOKEN_URL: TENANT_URL };
  const BOTH = { field: "HITL_APPROVER_GROUPS", message: "Must not be set together with HITL_APPROVER_TEAMS: a person taken out of a group would keep the right the list gives" } as const;
  const SHARED = {
    field: "BOT_TOKEN_URL",
    message: "must be the tenant's own token endpoint (https://login.microsoftonline.com/<tenant>/oauth2/v2.0/token) when HITL_APPROVER_GROUPS is set: the groups are read as the bot's app in that tenant",
  } as const;
  it.each([
    ["the list, over the shared sign-in", BY_LIST, []],
    ["groups, over the tenant's sign-in", BY_GROUP, []],
    ["groups with no bot", { ...BY_GROUP, BOT_APP_ID: undefined, BOT_TOKEN_URL: undefined }, []],
    ["groups beside the list", { ...BY_GROUP, HITL_APPROVER_TEAMS: LIST }, [BOTH]],
    ["groups over the default sign-in", { ...BY_GROUP, BOT_TOKEN_URL: undefined }, [SHARED]],
    ["groups over the shared Bot Framework sign-in", { ...BY_GROUP, BOT_TOKEN_URL: "https://login.microsoftonline.com/botframework.com/oauth2/v2.0/token" }, [SHARED]],
    ["groups over any organisation's sign-in", { ...BY_GROUP, BOT_TOKEN_URL: "https://login.microsoftonline.com/organizations/oauth2/v2.0/token" }, [SHARED]],
  ] as const)("%s", (_case, fields, issues) => {
    expect(approverSourceIssues(fields)).toEqual(issues);
  });
});

describe("botTransportIssues", () => {
  const MISSING = { field: "BOT_APP_PASSWORD", message: "BOT_APP_CERTIFICATE_PATH or BOT_APP_PASSWORD is required when BOT_APP_ID is set" } as const;
  const BOTH = { field: "BOT_APP_CERTIFICATE_PATH", message: "Must not be set together with BOT_APP_PASSWORD: the bot has one credential" } as const;
  const NONE = { BOT_APP_ID: undefined, BOT_APP_CERTIFICATE_PATH: undefined, BOT_APP_PASSWORD: undefined };
  const BOT = { ...NONE, BOT_APP_ID: "bot" };
  it.each([
    ["no bot transport", NONE, []],
    ["the app id and password", { ...BOT, BOT_APP_PASSWORD: "pw" }, []],
    ["the app id and certificate", { ...BOT, BOT_APP_CERTIFICATE_PATH: "/bot.pem" }, []],
    ["a certificate beside a blank password", { ...BOT, BOT_APP_CERTIFICATE_PATH: "/bot.pem", BOT_APP_PASSWORD: "" }, []],
    ["an app id with no credential", BOT, [MISSING]],
    ["an app id with a blank password", { ...BOT, BOT_APP_PASSWORD: "" }, [MISSING]],
    ["both credentials", { ...BOT, BOT_APP_CERTIFICATE_PATH: "/bot.pem", BOT_APP_PASSWORD: "pw" }, [BOTH]],
    ["a password with no app id", { ...NONE, BOT_APP_PASSWORD: "pw" }, []],
    ["a certificate with no app id", { ...NONE, BOT_APP_CERTIFICATE_PATH: "/bot.pem" }, []],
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
      REVIEW_PAGE_CLIENT_ID: "page",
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
      "REVIEW_PAGE_CLIENT_ID",
      "FUGUE_SECRETS_REF",
    ]);
  });
});
