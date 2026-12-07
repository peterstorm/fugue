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

export type ConfigFault = { readonly kind: "config-invalid"; readonly why: string };

const why = (error: z.ZodError): string => error.issues.map((i) => `${i.path.join(".") || "(config)"}: ${i.message}`).join("; ");

/** The configuration as served at /config.json. */
export const parseFrontendConfig = (raw: unknown): { readonly ok: true; readonly value: FrontendConfig } | { readonly ok: false; readonly error: ConfigFault } => {
  const parsed = FrontendConfigWire.safeParse(raw);
  return parsed.success ? { ok: true, value: parsed.data } : { ok: false, error: { kind: "config-invalid", why: why(parsed.error) } };
};

/** The configuration from the server's environment; names the variable, never a value. */
export const frontendConfigFromEnv = (env: Readonly<Record<string, string | undefined>>) =>
  parseFrontendConfig({
    keycloak: { url: env["KEYCLOAK_URL"], realm: env["KEYCLOAK_REALM"], clientId: env["KEYCLOAK_CLIENT_ID"], idpHint: env["KEYCLOAK_IDP_HINT"] || undefined },
    entra: { tenantId: env["ENTRA_TENANT_ID"], clientId: env["ENTRA_SPA_CLIENT_ID"] },
    fallback: env["MSAL_FALLBACK"] ?? "redirect",
    dagId: env["DEFAULT_DAG"] ?? "e2e-sites",
    input: env["DEFAULT_INPUT"] ?? "{}",
  });
