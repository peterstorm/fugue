/**
 * The app's configuration: where the realm is, which Entra client the browser
 * requests user tokens as, and what MSAL does when no silent path answers.
 * The server parses it from its environment once and serves it at
 * /config.json; the browser parses what it is served. Pure.
 */

import { z } from "zod";

const Guid = z
  .string()
  .regex(/^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/, "a GUID")
  .transform((s) => s.toLowerCase());

export const FrontendConfigWire = z.object({
  keycloak: z.object({
    url: z.url(),
    realm: z.string().min(1),
    clientId: z.string().min(1),
    /** The realm's Entra identity provider alias: sign-in goes straight to Entra. Absent, Keycloak shows its own login page. */
    idpHint: z.string().min(1).optional(),
  }),
  entra: z.object({
    tenantId: Guid,
    /** The Entra single-page-application client, one of the host's DELEGATED_CLIENT_APPS. */
    clientId: Guid,
  }),
  fallback: z.enum(["redirect", "popup", "none"]),
  /** The DAG and input the form starts with. */
  dagId: z.string().min(1),
  input: z.string(),
});

export type FrontendConfig = z.infer<typeof FrontendConfigWire>;

/** Why a configuration was refused: each offending setting named with what it must be, never its value. */
export type ConfigFault = { readonly kind: "config-invalid"; readonly why: string };

type Parsed = { readonly ok: true; readonly value: FrontendConfig } | { readonly ok: false; readonly error: ConfigFault };

/** Parses `raw`, naming each refused field by `nameOf` its config path. */
const parseNaming = (raw: unknown, nameOf: (path: string) => string): Parsed => {
  const parsed = FrontendConfigWire.safeParse(raw);
  if (parsed.success) return { ok: true, value: parsed.data };
  const why = parsed.error.issues.map((i) => `${nameOf(i.path.join("."))}: ${i.message}`).join("; ");
  return { ok: false, error: { kind: "config-invalid", why } };
};

/** The configuration as served at /config.json; a fault names the config field (`entra.tenantId`), never its value. */
export const parseFrontendConfig = (raw: unknown): Parsed => parseNaming(raw, (path) => path || "(config)");

/** The environment variable each config field is read from. */
export const ENV_VARIABLE_OF = {
  "keycloak.url": "KEYCLOAK_URL",
  "keycloak.realm": "KEYCLOAK_REALM",
  "keycloak.clientId": "KEYCLOAK_CLIENT_ID",
  "keycloak.idpHint": "KEYCLOAK_IDP_HINT",
  "entra.tenantId": "ENTRA_TENANT_ID",
  "entra.clientId": "ENTRA_SPA_CLIENT_ID",
  fallback: "MSAL_FALLBACK",
  dagId: "DEFAULT_DAG",
  input: "DEFAULT_INPUT",
} as const;

const isConfigPath = (path: string): path is keyof typeof ENV_VARIABLE_OF => path in ENV_VARIABLE_OF;

/** The configuration from the server's environment; a fault names the environment variable (`ENTRA_TENANT_ID`), never its value. */
export const frontendConfigFromEnv = (env: Readonly<Record<string, string | undefined>>): Parsed => {
  const read = (path: keyof typeof ENV_VARIABLE_OF): string | undefined => env[ENV_VARIABLE_OF[path]];
  return parseNaming(
    {
      keycloak: { url: read("keycloak.url"), realm: read("keycloak.realm"), clientId: read("keycloak.clientId"), idpHint: read("keycloak.idpHint") || undefined },
      entra: { tenantId: read("entra.tenantId"), clientId: read("entra.clientId") },
      fallback: read("fallback") ?? "redirect",
      dagId: read("dagId") ?? "e2e-sites",
      input: read("input") ?? "{}",
    },
    (path) => (isConfigPath(path) ? ENV_VARIABLE_OF[path] : path || "(environment)"),
  );
};
