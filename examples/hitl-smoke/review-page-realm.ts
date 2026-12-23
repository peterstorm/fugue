#!/usr/bin/env bun
/**
 * Prints the throwaway Keycloak realm of the review page's live check, for
 * `--import-realm`: the page's public client as docs/hitl-teams.md describes
 * it, a reviewer in the smoke DAG's team, and an outsider in another team.
 *
 * Env: SMOKE_BASE_URL, SMOKE_REVIEWER_PASSWORD, SMOKE_OUTSIDER_PASSWORD (required).
 */

const required = (name: string): string => {
  const value = process.env[name];
  if (!value) {
    console.error(`${name} is required.`);
    process.exit(2);
  }
  return value;
};

const claim = (name: string, multivalued: boolean) => ({
  name,
  protocol: "openid-connect",
  protocolMapper: "oidc-usermodel-attribute-mapper",
  config: { "user.attribute": name, "claim.name": name, "jsonType.label": "String", multivalued: String(multivalued), "access.token.claim": "true" },
});

const user = (username: string, team: string, password: string) => ({
  username,
  enabled: true,
  emailVerified: true,
  email: `${username}@example.test`,
  firstName: "Smoke",
  lastName: username,
  credentials: [{ type: "password", value: password, temporary: false }],
  attributes: { entra_oid: [crypto.randomUUID()], entra_tid: [crypto.randomUUID()], teams: [team] },
});

const base = required("SMOKE_BASE_URL");

console.log(
  JSON.stringify({
    realm: "fugue-smoke",
    enabled: true,
    // Shorter than a reviewer reads: the page must renew it before it decides.
    accessTokenLifespan: 20,
    components: {
      "org.keycloak.userprofile.UserProfileProvider": [
        {
          providerId: "declarative-user-profile",
          config: {
            "kc.user.profile.config": [
              JSON.stringify({
                attributes: ["username", "email", "firstName", "lastName"].map((name) => ({ name, permissions: { view: ["admin", "user"], edit: ["admin"] } })),
                unmanagedAttributePolicy: "ADMIN_EDIT",
              }),
            ],
          },
        },
      ],
    },
    clients: [
      {
        clientId: "fugue-review-page",
        publicClient: true,
        standardFlowEnabled: true,
        implicitFlowEnabled: false,
        directAccessGrantsEnabled: false,
        redirectUris: [`${base}/review`],
        webOrigins: [new URL(base).origin],
        attributes: { "pkce.code.challenge.method": "S256" },
        protocolMappers: [
          { name: "fugue-host", protocol: "openid-connect", protocolMapper: "oidc-audience-mapper", config: { "included.custom.audience": "fugue-host", "access.token.claim": "true" } },
          claim("entra_oid", false),
          claim("entra_tid", false),
          claim("teams", true),
        ],
      },
    ],
    users: [user("reviewer", "demo", required("SMOKE_REVIEWER_PASSWORD")), user("outsider", "other", required("SMOKE_OUTSIDER_PASSWORD"))],
  }),
);
