/**
 * Tests for the Entra / Keycloak agent-client config additions
 * (domain/config.ts).
 *
 * @satisfies FR-001 — the host accepts the Entra identity keys, Keycloak agent
 *   credentials, and a Dynamics org host, and REJECTS a malformed value at
 *   boot naming its key, whatever the leg state (FR-017, FR-019, D4).
 * @satisfies SC-001 — a host with NONE of the new fields set boots unchanged
 *   (zero-regression baseline).
 */

import { describe, it, expect } from "bun:test";
import * as fc from "fast-check";
import { CAPABILITY_CATALOG, loadCapabilityCatalog, parseCapabilityName, uncataloguedAssignmentsOf, type AssignedScopes } from "../capability-catalog.js";
import { parseHostConfig } from "../config.js";
import * as hostConfig from "../config.js";
import { parseDelegatedScope } from "../delegated-scope.js";
import { unwrap, VALID_HOST_ENV } from "./fixtures.js";
import { A_BOT } from "./fixtures/bot-app-id.js";

const CODE_CATALOG = unwrap(loadCapabilityCatalog(CAPABILITY_CATALOG));

/** A fresh copy of the fixtures' minimal env that parses successfully (no security config set). */
const baseEnv = (): Record<string, string | undefined> => ({ ...VALID_HOST_ENV });

describe("HostConfig — zero-regression baseline (SC-001)", () => {
  it("boots with NONE of the new security fields set", () => {
    const result = parseHostConfig(baseEnv());
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.ENTRA_TENANT_ID).toBeUndefined();
    expect(result.value.ENTRA_AGENT_IDENTITIES).toBeUndefined();
    expect(result.value.ENTRA_IDENTITY_MODEL).toBeUndefined();
    expect(result.value.DELEGATED_CUSTODY_KEYS).toBeUndefined();
    expect(result.value.KEYCLOAK_TOKEN_URL).toBeUndefined();
    expect(result.value.DYNAMICS_ORG_HOST).toBeUndefined();
    // Unset credentials → empty map (fail-closed default).
    expect(result.value.KEYCLOAK_AGENT_CLIENT_CREDENTIALS).toEqual({});
  });
});

describe("HostConfig — per-tenant Redis ACL (ADR-0067)", () => {
  it("defaults SUPERVISOR_REDIS_ACL_ENABLED to false and leaves worker ACL creds unset", () => {
    const result = parseHostConfig(baseEnv());
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.SUPERVISOR_REDIS_ACL_ENABLED).toBe(false);
    expect(result.value.FUGUE_REDIS_ACL_USERNAME).toBeUndefined();
    expect(result.value.FUGUE_REDIS_ACL_PASSWORD).toBeUndefined();
  });

  it("coerces the string flag 'true' to boolean true (env vars are strings)", () => {
    const result = parseHostConfig({ ...baseEnv(), SUPERVISOR_REDIS_ACL_ENABLED: "true" });
    expect(result.ok && result.value.SUPERVISOR_REDIS_ACL_ENABLED).toBe(true);
  });

  it("carries the worker ACL credential env vars when the supervisor injected them", () => {
    const result = parseHostConfig({
      ...baseEnv(),
      FUGUE_REDIS_ACL_USERNAME: "fugue-tenant-acme",
      FUGUE_REDIS_ACL_PASSWORD: "minted-secret-256",
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.FUGUE_REDIS_ACL_USERNAME).toBe("fugue-tenant-acme");
    expect(result.value.FUGUE_REDIS_ACL_PASSWORD).toBe("minted-secret-256");
  });
});

// ── Identity topology keys (AD-3, D4, FR-017, FR-019) ─────────────────────────

const TENANT = "3f6c1a52-8d4e-4b7a-9c21-5e0d7f8a9b10";
const BLUEPRINT = "b1e2c3d4-5f60-4718-a9b0-c1d2e3f4a5b6";
const MAIL_ENTRA = "a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d";
const CLIENT_APP = "c0ffee00-1234-4abc-8def-0123456789ab";
const KEY_32 = Buffer.from(new Uint8Array(32).fill(5)).toString("base64");
const KEY_31 = Buffer.from(new Uint8Array(31).fill(5)).toString("base64");
const KEY_33 = Buffer.from(new Uint8Array(33).fill(5)).toString("base64");

/** The env with `extra` set, parsed by loadConfig's parser. */
const parsedWith = (extra: Record<string, string | undefined>) => parseHostConfig({ ...baseEnv(), ...extra });

/** loadConfig refuses the env with config-invalid naming `key`; returns the message for further checks. */
const refusedNaming = (extra: Record<string, string | undefined>, key: string): string => {
  const result = parsedWith(extra);
  if (result.ok || result.error.kind !== "config-invalid") throw new Error(`expected config-invalid for ${JSON.stringify(extra)}`);
  expect(result.error.message).toContain(key);
  return result.error.message;
};

describe("HostConfig — the Entra identity keys parse without pairing: leg presence is gated by planAuthorityLegs", () => {
  it("ENTRA_TENANT_ID alone parses (a partial leg is dark, not refused at loadConfig)", () => {
    const result = parsedWith({ ENTRA_TENANT_ID: TENANT });
    expect(result.ok && result.value.ENTRA_TENANT_ID).toBe(TENANT as never);
  });

  it("an upper-case tenant GUID reads as its lowercase spelling", () => {
    const result = parsedWith({ ENTRA_TENANT_ID: TENANT.toUpperCase() });
    expect(result.ok && result.value.ENTRA_TENANT_ID).toBe(TENANT as never);
  });

  it("a tenant that is no GUID is refused naming ENTRA_TENANT_ID", () => {
    refusedNaming({ ENTRA_TENANT_ID: "contoso.onmicrosoft.com" }, "ENTRA_TENANT_ID");
  });

  it("ENTRA_CLIENT_ID still parses as a raw string so the leg plan can refuse it by name (removed-key)", () => {
    const result = parsedWith({ ENTRA_CLIENT_ID: "fugue-agents" });
    expect(result.ok && result.value.ENTRA_CLIENT_ID).toBe("fugue-agents");
  });

  it("ENTRA_IDENTITY_MODEL is kept raw: an unknown model is the leg plan's identity-model-unknown, not a parse error", () => {
    const result = parsedWith({ ENTRA_IDENTITY_MODEL: "per-tenant" });
    expect(result.ok && result.value.ENTRA_IDENTITY_MODEL).toBe("per-tenant");
  });

  it("ENTRA_AGENT_BLUEPRINTS parses as agent client → lowercase blueprint client id; each value must be a GUID", () => {
    const result = parsedWith({ ENTRA_AGENT_BLUEPRINTS: JSON.stringify({ "fugue-agent-mail": BLUEPRINT.toUpperCase() }) });
    expect(result.ok && result.value.ENTRA_AGENT_BLUEPRINTS).toEqual({ "fugue-agent-mail": BLUEPRINT } as never);
    const unset = parsedWith({});
    expect(unset.ok && unset.value.ENTRA_AGENT_BLUEPRINTS).toBeUndefined();
    refusedNaming({ ENTRA_AGENT_BLUEPRINTS: JSON.stringify({ "fugue-agent-mail": "fugue-blueprint" }) }, "ENTRA_AGENT_BLUEPRINTS");
    refusedNaming({ ENTRA_AGENT_BLUEPRINTS: BLUEPRINT }, "ENTRA_AGENT_BLUEPRINTS");
  });

  it("ENTRA_AGENT_IDENTITIES parses as agent client → lowercase Entra app id; unset stays undefined", () => {
    const result = parsedWith({ ENTRA_AGENT_IDENTITIES: JSON.stringify({ "fugue-agent-mail": MAIL_ENTRA.toUpperCase() }) });
    expect(result.ok && result.value.ENTRA_AGENT_IDENTITIES).toEqual({ "fugue-agent-mail": MAIL_ENTRA } as never);
    const unset = parsedWith({});
    expect(unset.ok && unset.value.ENTRA_AGENT_IDENTITIES).toBeUndefined();
  });

  it.each([
    ["invalid JSON", "{nope"],
    ["an array", "[]"],
    ["a non-GUID identity", JSON.stringify({ "fugue-agent-mail": "not-a-guid" })],
    ["an empty agent client id", JSON.stringify({ "": MAIL_ENTRA })],
  ])("ENTRA_AGENT_IDENTITIES as %s is refused naming the key", (_case, raw) => {
    refusedNaming({ ENTRA_AGENT_IDENTITIES: raw }, "ENTRA_AGENT_IDENTITIES");
  });

  it("an agent client id parseAgentClientId refuses (the empty key) is refused naming that key", () => {
    const message = refusedNaming({ ENTRA_AGENT_IDENTITIES: JSON.stringify({ "": MAIL_ENTRA }) }, "ENTRA_AGENT_IDENTITIES");
    expect(message).toBe('ENTRA_AGENT_IDENTITIES: ENTRA_AGENT_IDENTITIES must key each entry by an agent client id (not: "")');
  });

  it("a refused agent client id and a non-GUID identity are both named, neither dropped", () => {
    const message = refusedNaming(
      { ENTRA_AGENT_IDENTITIES: JSON.stringify({ "": MAIL_ENTRA, "fugue-agent-mail": "not-a-guid" }) },
      "ENTRA_AGENT_IDENTITIES",
    );
    expect(message).toBe(
      'ENTRA_AGENT_IDENTITIES: ENTRA_AGENT_IDENTITIES must key each entry by an agent client id (not: ""); ENTRA_AGENT_IDENTITIES must map each agent client to an Entra GUID (not one for: fugue-agent-mail)',
    );
  });
});

describe("HostConfig — DELEGATED_CUSTODY_KEYS keyring shape (every key 32 bytes, active among them)", () => {
  it("a well-formed keyring parses into the active kid with its key and the retired kids' decoded keys", () => {
    const result = parsedWith({ DELEGATED_CUSTODY_KEYS: JSON.stringify({ active: "k2", keys: { k1: KEY_32, k2: KEY_32 } }) });
    if (!result.ok) throw new Error(JSON.stringify(result.error));
    const keyring = result.value.DELEGATED_CUSTODY_KEYS;
    // Widened, not cast: the retired keys read by a literal kid.
    const retired: ReadonlyMap<string, Uint8Array> | undefined = keyring?.retired;
    expect<string | undefined>(keyring?.active.kid).toBe("k2");
    expect(keyring?.active.key).toEqual(new Uint8Array(32).fill(5));
    expect([...(retired?.keys() ?? [])]).toEqual(["k1"]);
    expect(retired?.get("k1")).toEqual(new Uint8Array(32).fill(5));
  });

  it("unset loads as undefined", () => {
    const result = parsedWith({});
    expect(result.ok && result.value.DELEGATED_CUSTODY_KEYS).toBeUndefined();
  });

  it.each([
    ["invalid JSON", "{nope"],
    ["a 31-byte key", JSON.stringify({ active: "k1", keys: { k1: KEY_31 } })],
    ["a 33-byte key", JSON.stringify({ active: "k1", keys: { k1: KEY_33 } })],
    ["a key that is not base64", JSON.stringify({ active: "k1", keys: { k1: "!".repeat(44) } })],
    ["an active kid outside the keys", JSON.stringify({ active: "k9", keys: { k1: KEY_32 } })],
    ["no keys", JSON.stringify({ active: "k1", keys: {} })],
    ["no active kid", JSON.stringify({ keys: { k1: KEY_32 } })],
    ["an extra field", JSON.stringify({ active: "k1", keys: { k1: KEY_32 }, rotate: true })],
  ])("%s is refused naming the key, never echoing key material", (_case, raw) => {
    const message = refusedNaming({ DELEGATED_CUSTODY_KEYS: raw }, "DELEGATED_CUSTODY_KEYS");
    for (const material of [KEY_31, KEY_32, KEY_33]) expect(message).not.toContain(material);
  });
});

describe("HostConfig — DELEGATED_CUSTODY_MAX_SEC (optional positive integer, FR-017)", () => {
  it("unset loads as undefined (the leg plan resolves the default)", () => {
    const result = parsedWith({});
    expect(result.ok && result.value.DELEGATED_CUSTODY_MAX_SEC).toBeUndefined();
  });

  it("a positive integer parses", () => {
    const result = parsedWith({ DELEGATED_CUSTODY_MAX_SEC: "3600" });
    expect<number | false | undefined>(result.ok && result.value.DELEGATED_CUSTODY_MAX_SEC).toBe(3600);
  });

  it.each(["0", "-1", "1.5", "", "7d"])("%p fails loadConfig naming the key", (raw) => {
    refusedNaming({ DELEGATED_CUSTODY_MAX_SEC: raw }, "DELEGATED_CUSTODY_MAX_SEC");
  });
});

describe("HostConfig — CAPABILITY_AUTHORITY (ADR-0108): a JSON object, read at boot against the catalog", () => {
  const OVERRIDE = { "msgraph:sites.read": { authority: "delegated", permissions: ["Sites.Read.All"] } };

  it("unset loads as undefined: the catalog's own modes stand", () => {
    const result = parsedWith({});
    expect(result.ok && result.value.CAPABILITY_AUTHORITY).toBeUndefined();
  });

  it("a JSON object loads as that object, frozen, its entries unparsed (the catalog reads them at boot)", () => {
    const result = parsedWith({ CAPABILITY_AUTHORITY: JSON.stringify({ ...OVERRIDE, "msgraph:none": { authority: "owner" } }) });
    if (!result.ok) throw new Error(JSON.stringify(result.error));
    expect(result.value.CAPABILITY_AUTHORITY).toEqual({ ...OVERRIDE, "msgraph:none": { authority: "owner" } });
    expect(Object.isFrozen(result.value.CAPABILITY_AUTHORITY)).toBe(true);
  });

  it("the object loadConfig answers applies at boot", () => {
    const result = parsedWith({ CAPABILITY_AUTHORITY: JSON.stringify(OVERRIDE) });
    if (!result.ok) throw new Error(JSON.stringify(result.error));
    const catalog = unwrap(loadCapabilityCatalog(CAPABILITY_CATALOG, result.value.CAPABILITY_AUTHORITY));
    expect(catalog.get("msgraph:sites.read")?.definition.authority).toBe("delegated");
  });

  it.each([
    ["not JSON", "{msgraph:sites.read", "must be valid JSON"],
    ["blank", "", "must be valid JSON"],
    ["an array", JSON.stringify([OVERRIDE]), "must be a JSON object"],
    ["a string", JSON.stringify("delegated"), "must be a JSON object"],
    ["null", "null", "must be a JSON object"],
  ])("%s fails loadConfig naming the key, never echoing the value", (_case, raw, message) => {
    const refusal = refusedNaming({ CAPABILITY_AUTHORITY: raw }, "CAPABILITY_AUTHORITY");
    expect(refusal).toContain(message);
    if (raw.length > 4) expect(refusal).not.toContain(raw);
  });
});

describe("HostConfig — DELEGATED_CLIENT_APPS and DELEGATED_SCOPE (no defaults, D4)", () => {
  it("DELEGATED_CLIENT_APPS parses comma-separated GUIDs into lowercase client ids", () => {
    const result = parsedWith({ DELEGATED_CLIENT_APPS: `${CLIENT_APP},${MAIL_ENTRA.toUpperCase()}` });
    expect(result.ok && result.value.DELEGATED_CLIENT_APPS).toEqual([CLIENT_APP, MAIL_ENTRA] as never);
  });

  it("DELEGATED_CLIENT_APPS holds a client listed twice, in any letter case, once, in first-listed order", () => {
    const result = parsedWith({ DELEGATED_CLIENT_APPS: `${MAIL_ENTRA},${CLIENT_APP},${MAIL_ENTRA.toUpperCase()}` });
    expect(result.ok && result.value.DELEGATED_CLIENT_APPS).toEqual([MAIL_ENTRA, CLIENT_APP] as never);
  });

  it.each(["", "not-a-guid", `${CLIENT_APP},,${MAIL_ENTRA}`, `${CLIENT_APP},`])(
    "DELEGATED_CLIENT_APPS %p fails loadConfig naming the key",
    (raw) => {
      refusedNaming({ DELEGATED_CLIENT_APPS: raw }, "DELEGATED_CLIENT_APPS");
    },
  );

  it("DELEGATED_SCOPE parses one scope token", () => {
    const result = parsedWith({ DELEGATED_SCOPE: "access_agent" });
    expect(result.ok && result.value.DELEGATED_SCOPE).toBe("access_agent" as never);
  });

  it.each(["", "a b", " access_agent"])("DELEGATED_SCOPE %p fails loadConfig naming the key", (raw) => {
    refusedNaming({ DELEGATED_SCOPE: raw }, "DELEGATED_SCOPE");
  });

  it.each(["", "a b", "access\"agent", "access\\agent", "scope\t", "scöpe"])(
    "parseDelegatedScope's refusal of %p is the one config-invalid issue at DELEGATED_SCOPE",
    (raw) => {
      expect(parseDelegatedScope(raw)).toEqual({ ok: false, error: { kind: "delegated-scope-invalid", raw } });
      const result = parsedWith({ DELEGATED_SCOPE: raw });
      if (result.ok) throw new Error(`expected DELEGATED_SCOPE ${JSON.stringify(raw)} to be refused`);
      expect(result.error).toEqual({ kind: "config-invalid", message: "DELEGATED_SCOPE: must be one OAuth scope token (no whitespace)" });
    },
  );

  it("the DelegatedScope loadConfig answers is parseDelegatedScope's", () => {
    const result = parsedWith({ DELEGATED_SCOPE: "api://fugue/access_agent" });
    if (!result.ok) throw new Error(JSON.stringify(result.error));
    expect(result.value.DELEGATED_SCOPE).toEqual(unwrap(parseDelegatedScope("api://fugue/access_agent")));
  });

  it("both unset load as undefined: never a default allowlist or scope", () => {
    const result = parsedWith({});
    expect(result.ok && result.value.DELEGATED_CLIENT_APPS).toBeUndefined();
    expect(result.ok && result.value.DELEGATED_SCOPE).toBeUndefined();
  });
});

// ── parseDelegatedScope: the only DelegatedScope builder ─────────────────────

/** RFC 6749 §3.3 scope-token, stated by code point: %x21 / %x23-5B / %x5D-7E. */
const isScopeTokenChar = (c: string): boolean => {
  const code = c.codePointAt(0) ?? -1;
  return code === 0x21 || (code >= 0x23 && code <= 0x5b) || (code >= 0x5d && code <= 0x7e);
};

const SCOPE_TOKEN_CHARS: readonly string[] = Array.from({ length: 0x7f }, (_, code) => String.fromCodePoint(code)).filter(isScopeTokenChar);

/** A well-formed scope token: one or more scope-token characters. */
const scopeTokenArb = fc.array(fc.constantFrom(...SCOPE_TOKEN_CHARS), { minLength: 1, maxLength: 40 }).map((chars) => chars.join(""));

/** Any string: ASCII (space, quote, backslash and controls included) and beyond. */
const anyScopeArb = fc.oneof(fc.string({ unit: "grapheme-ascii", maxLength: 40 }), fc.string({ unit: "binary", maxLength: 20 }), scopeTokenArb);

describe("parseDelegatedScope (RFC 6749 §3.3 scope-token)", () => {
  it("accepts exactly the non-empty strings of scope-token characters; every refusal is reported with the raw value", async () => {
    await fc.assert(
      fc.property(anyScopeArb, (raw) => {
        const parsed = parseDelegatedScope(raw);
        const wellFormed = raw.length > 0 && [...raw].every(isScopeTokenChar);
        expect<unknown>(parsed).toEqual(wellFormed ? { ok: true, value: raw } : { ok: false, error: { kind: "delegated-scope-invalid", raw } });
      }),
    );
  });

  it("every accepted scope round-trips unchanged, and parsing it again answers the same scope", async () => {
    await fc.assert(
      fc.property(scopeTokenArb, (raw) => {
        const scope = unwrap(parseDelegatedScope(raw));
        expect<string>(scope).toBe(raw);
        expect<unknown>(parseDelegatedScope(scope)).toEqual({ ok: true, value: scope });
      }),
    );
  });

  it("a scope token with a space, a quote, a backslash or a control character spliced in is refused", async () => {
    await fc.assert(
      fc.property(scopeTokenArb, fc.constantFrom(" ", "\"", "\\", "\t", "\n", "\u007f", "\u00a0"), fc.nat(), (token, bad, at) => {
        const i = at % (token.length + 1);
        const raw = `${token.slice(0, i)}${bad}${token.slice(i)}`;
        expect(parseDelegatedScope(raw)).toEqual({ ok: false, error: { kind: "delegated-scope-invalid", raw } });
      }),
    );
  });

  it("examples: access_agent and api://fugue/.default parse; the empty string does not", () => {
    expect<unknown>(parseDelegatedScope("access_agent")).toEqual({ ok: true, value: "access_agent" });
    expect(parseDelegatedScope("api://fugue/.default").ok).toBe(true);
    expect(parseDelegatedScope("")).toEqual({ ok: false, error: { kind: "delegated-scope-invalid", raw: "" } });
  });
});

describe("HostConfig — REDIS_URL stays required (custody depends on it, D2)", () => {
  it("an env without REDIS_URL is refused naming it", () => {
    refusedNaming({ REDIS_URL: undefined }, "REDIS_URL");
  });
});

describe("HostConfig — AGENT_CLIENT_SCOPES names are shape-checked as <provider>:<operation>", () => {
  // Config holds no catalog: a well-formed name the loaded catalog does not
  // define parses here, and the run-authority wiring, which holds the boot
  // catalog, reports it (adapters/run-authority-wiring.ts).
  it.each(["msgraph:mail.send", "msgrpah:mail.send", "dynamics:accounts.read", "crm-v2:Contacts_Read-1"])(
    "the well-formed name %p parses as assigned",
    (scope) => {
      const result = parsedWith({ AGENT_CLIENT_SCOPES: JSON.stringify({ "fugue-agent-mail": [scope] }) });
      expect<unknown>(result.ok && result.value.AGENT_CLIENT_SCOPES).toEqual({ "fugue-agent-mail": [scope] });
    },
  );

  it("hands each assigned name over as the CapabilityName parseCapabilityName minted, the type the catalog's membership check takes", () => {
    const result = parsedWith({ AGENT_CLIENT_SCOPES: JSON.stringify({ "fugue-agent-mail": ["msgraph:mail.send", "crm:contacts.read"] }) });
    if (!result.ok) throw new Error("a well-formed policy parses");
    const assigned: AssignedScopes = result.value.AGENT_CLIENT_SCOPES;
    const minted = ["msgraph:mail.send", "crm:contacts.read"].map(parseCapabilityName);
    expect(minted.every((name) => name.ok)).toBe(true);
    expect<unknown>(assigned).toEqual({ "fugue-agent-mail": minted.flatMap((name) => (name.ok ? [name.value] : [])) });
    expect<unknown>(uncataloguedAssignmentsOf(assigned, CODE_CATALOG)).toEqual([{ agent: "fugue-agent-mail", scope: "crm:contacts.read" }]);
  });

  it("a malformed name is refused, naming the client and the scope", () => {
    const message = refusedNaming(
      { AGENT_CLIENT_SCOPES: JSON.stringify({ "fugue-agent-mail": ["dynamics:accounts.read", "msgrpah-mail.send"] }) },
      "AGENT_CLIENT_SCOPES",
    );
    expect(message).toContain("fugue-agent-mail");
    expect(message).toContain("msgrpah-mail.send");
    // Only the malformed name is named; its well-formed sibling is not.
    expect(message).not.toContain("dynamics:accounts.read");
  });

  it.each([
    ["no provider", ":mail.send"],
    ["no operation", "msgraph:"],
    ["an upper-case provider", "MSGraph:mail.send"],
    ["a provider starting with a digit", "1graph:mail.send"],
    ["two separators", "msgraph:mail:send"],
    ["an inner space", "msgraph:mail send"],
    ["an inherited Object.prototype name", "constructor"],
  ])("a name with %s is refused naming the key", (_case, scope) => {
    const message = refusedNaming({ AGENT_CLIENT_SCOPES: JSON.stringify({ "fugue-agent-mail": [scope] }) }, "AGENT_CLIENT_SCOPES");
    expect(message).toContain(JSON.stringify(scope));
  });
});

describe("HostConfig — KEYCLOAK_AGENT_CLIENT_CREDENTIALS (JSON, sensitive)", () => {
  it("parses a well-formed credential map", () => {
    const result = parseHostConfig({
      ...baseEnv(),
      KEYCLOAK_AGENT_CLIENT_CREDENTIALS: JSON.stringify({
        "fugue-agent-mail": { clientId: "kc-mail", clientSecret: "secret" },
      }),
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.KEYCLOAK_AGENT_CLIENT_CREDENTIALS).toEqual({
      "fugue-agent-mail": { clientId: "kc-mail", clientSecret: "secret" },
    });
  });

  it("rejects invalid JSON at boot", () => {
    const result = parseHostConfig({
      ...baseEnv(),
      KEYCLOAK_AGENT_CLIENT_CREDENTIALS: "{not json",
    });
    expect(result.ok).toBe(false);
    if (result.ok || result.error.kind !== "config-invalid") throw new Error("expected config-invalid");
    expect(result.error.message).toContain("valid JSON");
  });

  it("rejects a credential missing clientSecret at boot", () => {
    const result = parseHostConfig({
      ...baseEnv(),
      KEYCLOAK_AGENT_CLIENT_CREDENTIALS: JSON.stringify({
        "fugue-agent-mail": { clientId: "kc-mail" },
      }),
    });
    expect(result.ok).toBe(false);
    if (result.ok || result.error.kind !== "config-invalid") throw new Error("expected config-invalid");
    expect(result.error.message).toContain("clientId, clientSecret");
  });

  it("rejects an empty clientSecret at boot (non-empty strings required)", () => {
    const result = parseHostConfig({
      ...baseEnv(),
      KEYCLOAK_AGENT_CLIENT_CREDENTIALS: JSON.stringify({
        "fugue-agent-mail": { clientId: "kc-mail", clientSecret: "" },
      }),
    });
    expect(result.ok).toBe(false);
  });

  it("rejects an unknown extra key in a credential (.strict — no silent widening)", () => {
    const result = parseHostConfig({
      ...baseEnv(),
      KEYCLOAK_AGENT_CLIENT_CREDENTIALS: JSON.stringify({
        "fugue-agent-mail": { clientId: "kc-mail", clientSecret: "secret", extra: "nope" },
      }),
    });
    expect(result.ok).toBe(false);
    if (result.ok || result.error.kind !== "config-invalid") throw new Error("expected config-invalid");
  });
});

describe("HostConfig — KEYCLOAK_TOKEN_URL must be https (NFR-014)", () => {
  it("accepts an https token url", () => {
    const result = parseHostConfig({
      ...baseEnv(),
      KEYCLOAK_TOKEN_URL: "https://kc.example.com/realms/x/protocol/openid-connect/token",
    });
    expect(result.ok).toBe(true);
  });

  it("rejects a non-url token url", () => {
    const result = parseHostConfig({ ...baseEnv(), KEYCLOAK_TOKEN_URL: "not-a-url" });
    expect(result.ok).toBe(false);
  });

  it("rejects a well-formed cleartext http token url (secret leak, NFR-014)", () => {
    const result = parseHostConfig({
      ...baseEnv(),
      KEYCLOAK_TOKEN_URL: "http://kc.example.com/realms/x/protocol/openid-connect/token",
    });
    expect(result.ok).toBe(false);
    if (result.ok || result.error.kind !== "config-invalid") throw new Error("expected config-invalid");
    expect(result.error.message).toContain("KEYCLOAK_TOKEN_URL");
    expect(result.error.message).toContain("https://");
  });
});

describe("HostConfig — derived Keycloak token URL must be https (NFR-014)", () => {
  it("rejects creds + unset KEYCLOAK_TOKEN_URL + http:// REALM_JWT_ISSUER (derived URL leaks secret)", () => {
    const result = parseHostConfig({
      ...baseEnv(),
      // creds present → the agent client secret WILL be POSTed
      KEYCLOAK_AGENT_CLIENT_CREDENTIALS: JSON.stringify({
        "fugue-agent-mail": { clientId: "kc-mail", clientSecret: "secret" },
      }),
      // no explicit token url → the live endpoint derives it from the issuer
      // KEYCLOAK_TOKEN_URL intentionally unset
      REALM_JWT_ISSUER: "http://kc.example.com/realms/x",
    });
    expect(result.ok).toBe(false);
    if (result.ok || result.error.kind !== "config-invalid") throw new Error("expected config-invalid");
    expect(result.error.message).toContain("REALM_JWT_ISSUER");
    expect(result.error.message).toContain("https://");
  });

  it("accepts creds + unset KEYCLOAK_TOKEN_URL + https:// REALM_JWT_ISSUER (derived URL is https)", () => {
    const result = parseHostConfig({
      ...baseEnv(),
      KEYCLOAK_AGENT_CLIENT_CREDENTIALS: JSON.stringify({
        "fugue-agent-mail": { clientId: "kc-mail", clientSecret: "secret" },
      }),
      REALM_JWT_ISSUER: "https://kc.example.com/realms/x",
    });
    expect(result.ok).toBe(true);
  });

  it("accepts an http:// REALM_JWT_ISSUER with NO agent creds (JWKS-only, no secret POSTed — no regression)", () => {
    const result = parseHostConfig({
      ...baseEnv(),
      // KEYCLOAK_AGENT_CLIENT_CREDENTIALS intentionally unset → no secret is POSTed
      REALM_JWT_ISSUER: "http://localhost:8080/realms/x",
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.REALM_JWT_ISSUER).toBe("http://localhost:8080/realms/x");
  });

  it("allows creds + http:// REALM_JWT_ISSUER when KEYCLOAK_TOKEN_URL is an explicit https override (its own guard covers the secret)", () => {
    const result = parseHostConfig({
      ...baseEnv(),
      KEYCLOAK_AGENT_CLIENT_CREDENTIALS: JSON.stringify({
        "fugue-agent-mail": { clientId: "kc-mail", clientSecret: "secret" },
      }),
      KEYCLOAK_TOKEN_URL: "https://kc.example.com/realms/x/protocol/openid-connect/token",
      REALM_JWT_ISSUER: "http://kc.example.com/realms/x",
    });
    expect(result.ok).toBe(true);
  });
});

describe("HostConfig — REALM_JWT_AUDIENCE (non-empty, FR-306)", () => {
  it("defaults to fugue-host when unset", () => {
    const result = parseHostConfig(baseEnv());
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.REALM_JWT_AUDIENCE).toBe("fugue-host");
  });

  it("accepts an explicit non-empty audience", () => {
    const result = parseHostConfig({ ...baseEnv(), REALM_JWT_AUDIENCE: "my-host" });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.REALM_JWT_AUDIENCE).toBe("my-host");
  });

  it("REJECTS an explicitly-empty audience at boot (an empty expectation neuters the aud check)", () => {
    // `audienceMatches` treats "" as trivially satisfied by any token's aud
    // (a string aud equals "" never, but an array `aud.includes("")` would be
    // false too — yet a single-string expectation of "" collapses the check's
    // intent). Rather than reason about each branch, reject the weakening config
    // at boot so the audience guard can never be silently disarmed by env.
    const result = parseHostConfig({ ...baseEnv(), REALM_JWT_AUDIENCE: "" });
    expect(result.ok).toBe(false);
    if (result.ok || result.error.kind !== "config-invalid") throw new Error("expected config-invalid");
    expect(result.error.message).toContain("REALM_JWT_AUDIENCE");
  });
});

describe("HostConfig — DYNAMICS_ORG_HOST", () => {
  it("accepts and surfaces the org host when set", () => {
    const result = parseHostConfig({ ...baseEnv(), DYNAMICS_ORG_HOST: "org.crm4.dynamics.com" });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect<string | undefined>(result.value.DYNAMICS_ORG_HOST).toBe("org.crm4.dynamics.com");
  });

  it("refuses a blank org host at boot, naming the key: it would brand the bare https:// as an audience", () => {
    for (const blank of ["", " ", "\t"]) {
      const result = parseHostConfig({ ...baseEnv(), DYNAMICS_ORG_HOST: blank });
      if (result.ok || result.error.kind !== "config-invalid") throw new Error(`expected config-invalid for ${JSON.stringify(blank)}`);
      expect(result.error.message).toContain("DYNAMICS_ORG_HOST");
    }
  });
});

// ---------------------------------------------------------------------------
// The cross-field checks: each a pure function of the parsed fields, answering
// the issues it finds (field + message); HostConfigSchema's superRefine only
// composes them. Reached through the module namespace so each check is pinned
// by its exported name. realmIssuerIssues, workerModeIssues, botTransportIssues
// and documentsAdapterIssues are pinned in config-checks.test.ts, their one home.
// ---------------------------------------------------------------------------

describe("HostConfig cross-field check — llmProviderIssues", () => {
  it("anthropic without its key names ANTHROPIC_API_KEY", () => {
    expect(hostConfig.llmProviderIssues({ LLM_PROVIDER: "anthropic" })).toEqual([
      { field: "ANTHROPIC_API_KEY", message: "Required when LLM_PROVIDER is 'anthropic'" },
    ]);
  });

  it("anthropic with its key, and openai with its key, have no issue", () => {
    expect(hostConfig.llmProviderIssues({ LLM_PROVIDER: "anthropic", ANTHROPIC_API_KEY: "sk" })).toEqual([]);
    expect(hostConfig.llmProviderIssues({ LLM_PROVIDER: "openai", OPENAI_API_KEY: "sk" })).toEqual([]);
  });

  it("openai without its key names OPENAI_API_KEY (an anthropic key does not stand in)", () => {
    expect(hostConfig.llmProviderIssues({ LLM_PROVIDER: "openai", ANTHROPIC_API_KEY: "sk" })).toEqual([
      { field: "OPENAI_API_KEY", message: "Required when LLM_PROVIDER is 'openai'" },
    ]);
  });

  it("is total over LLM_PROVIDER only: a provider outside the enum is never read as azure", () => {
    // The schema admits only the three providers; the check matches each by name,
    // so a value no arm names is a defect, not a silent azure credential check.
    expect(() => hostConfig.llmProviderIssues({ LLM_PROVIDER: "bedrock" as never })).toThrow();
  });

  it("azure missing any one of its four fields is one issue at AZURE_OPENAI_ENDPOINT", () => {
    const azure = {
      LLM_PROVIDER: "azure" as const,
      AZURE_OPENAI_ENDPOINT: "https://azure.example",
      AZURE_OPENAI_API_KEY: "k",
      AZURE_OPENAI_DEPLOYMENT: "d",
      AZURE_OPENAI_MODEL: "m",
    };
    expect(hostConfig.llmProviderIssues(azure)).toEqual([]);
    for (const missing of ["AZURE_OPENAI_ENDPOINT", "AZURE_OPENAI_API_KEY", "AZURE_OPENAI_DEPLOYMENT", "AZURE_OPENAI_MODEL"] as const) {
      expect(hostConfig.llmProviderIssues({ ...azure, [missing]: undefined })).toEqual([
        {
          field: "AZURE_OPENAI_ENDPOINT",
          message: "AZURE_OPENAI_ENDPOINT, AZURE_OPENAI_API_KEY, AZURE_OPENAI_DEPLOYMENT, and AZURE_OPENAI_MODEL required when LLM_PROVIDER is 'azure'",
        },
      ]);
    }
  });
  it("cli requires CLI_LLM_DEFAULT_BACKEND and refuses TENANT_ID", () => {
    expect(hostConfig.llmProviderIssues({ LLM_PROVIDER: "cli" })).toEqual([
      { field: "CLI_LLM_DEFAULT_BACKEND", message: "Required when LLM_PROVIDER is 'cli' (one of: claude, agy, pi)" },
    ]);
    expect(hostConfig.llmProviderIssues({ LLM_PROVIDER: "cli", CLI_LLM_DEFAULT_BACKEND: "claude" })).toEqual([]);
    expect(hostConfig.llmProviderIssues({ LLM_PROVIDER: "cli", CLI_LLM_DEFAULT_BACKEND: "claude", TENANT_ID: "acme" })).toEqual([
      {
        field: "LLM_PROVIDER",
        message: "LLM_PROVIDER='cli' works on a single-tenant host only: local CLI subprocesses cannot be isolated per tenant",
      },
    ]);
  });
});

describe("HostConfig — LLM_PROVIDER=cli (single-tenant only)", () => {
  const cliEnv = (extra: Record<string, string | undefined> = {}): Record<string, string | undefined> => ({
    ...baseEnv(),
    LLM_PROVIDER: "cli",
    CLI_LLM_DEFAULT_BACKEND: "claude",
    ...extra,
  });

  it("parses default backend, fallback CSV, and timeout with defaults and exact boundaries", () => {
    const defaults = parseHostConfig(cliEnv());
    expect(defaults.ok).toBe(true);
    if (!defaults.ok) return;
    expect(defaults.value.LLM_PROVIDER).toBe("cli");
    if (defaults.value.LLM_PROVIDER === "cli") {
      expect(defaults.value.CLI_LLM_DEFAULT_BACKEND).toBe("claude");
      expect(defaults.value.CLI_LLM_FALLBACK).toEqual([]);
      expect(defaults.value.CLI_LLM_TIMEOUT_MS).toBe(120_000);
    }

    const custom = parseHostConfig(cliEnv({
      CLI_LLM_DEFAULT_BACKEND: "agy",
      CLI_LLM_FALLBACK: "claude:sonnet,pi:openai/gpt-4o:low",
      CLI_LLM_TIMEOUT_MS: "1000",
    }));
    expect(custom.ok).toBe(true);
    if (!custom.ok) return;
    expect(custom.value.LLM_PROVIDER).toBe("cli");
    if (custom.value.LLM_PROVIDER === "cli") {
      expect(custom.value.CLI_LLM_DEFAULT_BACKEND).toBe("agy");
      expect(custom.value.CLI_LLM_FALLBACK).toEqual([
        { backend: "claude", model: "sonnet" },
        { backend: "pi", provider: "openai", model: "gpt-4o", thinking: "low" },
      ]);
      expect(custom.value.CLI_LLM_TIMEOUT_MS).toBe(1_000);
    }

    const maxTimeout = parseHostConfig(cliEnv({ CLI_LLM_TIMEOUT_MS: "600000" }));
    expect(maxTimeout.ok).toBe(true);
    if (maxTimeout.ok && maxTimeout.value.LLM_PROVIDER === "cli") {
      expect(maxTimeout.value.CLI_LLM_TIMEOUT_MS).toBe(600_000);
    }
  });

  it("requires CLI_LLM_DEFAULT_BACKEND and refuses TENANT_ID (worker mode)", () => {
    refusedNaming({ LLM_PROVIDER: "cli" }, "CLI_LLM_DEFAULT_BACKEND");
    refusedNaming(
      { LLM_PROVIDER: "cli", CLI_LLM_DEFAULT_BACKEND: "claude", TENANT_ID: "acme", FUGUE_SECRETS_REF: "vault://acme" },
      "LLM_PROVIDER",
    );
  });

  it.each([
    ["unknown default backend", { CLI_LLM_DEFAULT_BACKEND: "gemini" }, "CLI_LLM_DEFAULT_BACKEND"],
    ["bare fallback entry", { CLI_LLM_FALLBACK: "sonnet" }, "CLI_LLM_FALLBACK"],
    ["trailing comma in fallback", { CLI_LLM_FALLBACK: "claude:sonnet," }, "CLI_LLM_FALLBACK"],
    ["duplicate fallback entry", { CLI_LLM_FALLBACK: "claude:sonnet,claude:sonnet" }, "CLI_LLM_FALLBACK"],
    [
      "more than 8 fallback entries",
      { CLI_LLM_FALLBACK: Array.from({ length: 9 }, (_, i) => `claude:m${i}`).join(",") },
      "CLI_LLM_FALLBACK",
    ],
    ["timeout below minimum", { CLI_LLM_TIMEOUT_MS: "999" }, "CLI_LLM_TIMEOUT_MS"],
    ["timeout above maximum", { CLI_LLM_TIMEOUT_MS: "600001" }, "CLI_LLM_TIMEOUT_MS"],
    ["non-integer timeout", { CLI_LLM_TIMEOUT_MS: "1500.5" }, "CLI_LLM_TIMEOUT_MS"],
    ["non-numeric timeout", { CLI_LLM_TIMEOUT_MS: "abc" }, "CLI_LLM_TIMEOUT_MS"],
  ])("rejects %s", (_label, extra, field) => {
    refusedNaming({ LLM_PROVIDER: "cli", CLI_LLM_DEFAULT_BACKEND: "claude", ...extra }, field);
  });

  it("parseSupervisorConfig refuses LLM_PROVIDER=cli even when single-tenant parseHostConfig accepts it", () => {
    const env = cliEnv();
    expect(parseHostConfig(env).ok).toBe(true);
    const sup = hostConfig.parseSupervisorConfig(env);
    expect(sup.ok).toBe(false);
    if (!sup.ok && sup.error.kind === "config-invalid") {
      expect(sup.error.message).toContain("LLM_PROVIDER");
      expect(sup.error.message).toContain("single-tenant host only");
    }
  });
});

describe("HostConfig cross-field check — secretBearingEndpointIssues", () => {
  it("no endpoint set, or every endpoint a clean https URL, has no issue", () => {
    expect(hostConfig.secretBearingEndpointIssues({})).toEqual([]);
    expect(hostConfig.secretBearingEndpointIssues({
      MSGRAPH_BASE_URL: "https://graph.example",
      MSGRAPH_TOKEN_URL: "https://login.example/token",
      CDRATOR_AUTH_URL: "https://auth.example",
      CDRATOR_URL: "https://core.example",
      TEAMS_WEBHOOK_URL: "https://teams.example/hook",
      BOT_TOKEN_URL: "https://bot.example/token",
      KEYCLOAK_TOKEN_URL: "https://kc.example/token",
    })).toEqual([]);
  });

  it("an http endpoint is refused with its own field's diagnostic", () => {
    expect(hostConfig.secretBearingEndpointIssues({ MSGRAPH_TOKEN_URL: "http://login.example/token" })).toEqual([
      { field: "MSGRAPH_TOKEN_URL", message: "must be an https:// URL (the MS Graph client secret is sent to this endpoint)" },
    ]);
    expect(hostConfig.secretBearingEndpointIssues({ KEYCLOAK_TOKEN_URL: "http://kc.example/token" })).toEqual([
      { field: "KEYCLOAK_TOKEN_URL", message: "must be an https:// URL (the agent client secret is sent to this endpoint)" },
    ]);
  });

  it("embedded URL credentials are refused uniformly, and every offender is reported in table order", () => {
    expect(hostConfig.secretBearingEndpointIssues({
      TEAMS_WEBHOOK_URL: "https://user:secret@teams.example/hook",
      MSGRAPH_BASE_URL: "http://graph.example",
    })).toEqual([
      { field: "MSGRAPH_BASE_URL", message: "must be an https:// URL (the bearer access token is sent to this endpoint)" },
      { field: "TEAMS_WEBHOOK_URL", message: "must not contain embedded URL credentials" },
    ]);
  });
});

describe("HostConfig cross-field check — cdratorCapabilityIssues", () => {
  it("CDRATOR_URL unset is the zero-regression baseline: nothing else is required", () => {
    expect(hostConfig.cdratorCapabilityIssues({ CDRATOR_GRANT_TYPE: "operator_password" })).toEqual([]);
  });

  it("the operator_password grant needs the auth URL, brand key, username and password", () => {
    expect(hostConfig.cdratorCapabilityIssues({ CDRATOR_URL: "https://core.example", CDRATOR_GRANT_TYPE: "operator_password" })).toEqual([
      { field: "CDRATOR_AUTH_URL", message: "Required when CDRATOR_URL is set" },
      { field: "CDRATOR_BRAND_KEY", message: "Required when CDRATOR_URL is set" },
      { field: "CDRATOR_USERNAME", message: "Required when CDRATOR_URL is set (operator_password grant)" },
      { field: "CDRATOR_PASSWORD", message: "Required when CDRATOR_URL is set (operator_password grant)" },
    ]);
  });

  it("the client_credentials grant needs the client id and secret, not a username or password", () => {
    expect(hostConfig.cdratorCapabilityIssues({
      CDRATOR_URL: "https://core.example",
      CDRATOR_AUTH_URL: "https://auth.example",
      CDRATOR_BRAND_KEY: "brand",
      CDRATOR_GRANT_TYPE: "client_credentials",
    })).toEqual([
      { field: "CDRATOR_CLIENT_ID", message: "Required when CDRATOR_GRANT_TYPE is 'client_credentials'" },
      { field: "CDRATOR_CLIENT_SECRET", message: "Required when CDRATOR_GRANT_TYPE is 'client_credentials'" },
    ]);
  });

  it("a complete capability has no issue", () => {
    expect(hostConfig.cdratorCapabilityIssues({
      CDRATOR_URL: "https://core.example",
      CDRATOR_AUTH_URL: "https://auth.example",
      CDRATOR_BRAND_KEY: "brand",
      CDRATOR_GRANT_TYPE: "operator_password",
      CDRATOR_USERNAME: "op",
      CDRATOR_PASSWORD: "pw",
    })).toEqual([]);
  });
});

describe("HostConfig cross-field check — cdratorBasicClientIssues", () => {
  it("the client id and secret are set together or not at all, naming the missing one", () => {
    expect(hostConfig.cdratorBasicClientIssues({})).toEqual([]);
    expect(hostConfig.cdratorBasicClientIssues({ CDRATOR_CLIENT_ID: "id", CDRATOR_CLIENT_SECRET: "s" })).toEqual([]);
    const message = "CDRATOR_CLIENT_ID and CDRATOR_CLIENT_SECRET must be set together (HTTP Basic on the token request needs both)";
    expect(hostConfig.cdratorBasicClientIssues({ CDRATOR_CLIENT_ID: "id" })).toEqual([{ field: "CDRATOR_CLIENT_SECRET", message }]);
    expect(hostConfig.cdratorBasicClientIssues({ CDRATOR_CLIENT_SECRET: "s" })).toEqual([{ field: "CDRATOR_CLIENT_ID", message }]);
  });
});

describe("HostConfig cross-field check — oracleCapabilityIssues", () => {
  it("ORACLE_CONNECT_STRING unset requires nothing", () => {
    expect(hostConfig.oracleCapabilityIssues({})).toEqual([]);
  });

  it("a connect string needs the user and password", () => {
    expect(hostConfig.oracleCapabilityIssues({ ORACLE_CONNECT_STRING: "db:1521/svc" })).toEqual([
      { field: "ORACLE_USER", message: "Required when ORACLE_CONNECT_STRING is set" },
      { field: "ORACLE_PASSWORD", message: "Required when ORACLE_CONNECT_STRING is set" },
    ]);
    expect(hostConfig.oracleCapabilityIssues({ ORACLE_CONNECT_STRING: "db:1521/svc", ORACLE_USER: "u", ORACLE_PASSWORD: "p" })).toEqual([]);
  });

  it("an inverted pool range is refused at ORACLE_POOL_MIN; an equal one is not", () => {
    expect(hostConfig.oracleCapabilityIssues({ ORACLE_POOL_MIN: 5, ORACLE_POOL_MAX: 4 })).toEqual([
      { field: "ORACLE_POOL_MIN", message: "ORACLE_POOL_MIN must not exceed ORACLE_POOL_MAX" },
    ]);
    expect(hostConfig.oracleCapabilityIssues({ ORACLE_POOL_MIN: 4, ORACLE_POOL_MAX: 4 })).toEqual([]);
    expect(hostConfig.oracleCapabilityIssues({ ORACLE_POOL_MIN: 5 })).toEqual([]);
    expect(hostConfig.oracleCapabilityIssues({ ORACLE_POOL_MAX: 1 })).toEqual([]);
  });
});

describe("HostConfig — the superRefine composes the cross-field checks in order", () => {
  it("issues from several checks reach parseHostConfig's message, each at its field", () => {
    const result = parseHostConfig({
      ...baseEnv(),
      BOT_APP_ID: A_BOT,
      TENANT_ID: "acme",
      ORACLE_POOL_MIN: "5",
      ORACLE_POOL_MAX: "4",
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toEqual({
      kind: "config-invalid",
      message:
        "ORACLE_POOL_MIN: ORACLE_POOL_MIN must not exceed ORACLE_POOL_MAX; " +
        "BOT_APP_PASSWORD: BOT_APP_CERTIFICATE_PATH or BOT_APP_PASSWORD is required when BOT_APP_ID is set; " +
        "FUGUE_SECRETS_REF: TENANT_ID and FUGUE_SECRETS_REF must be set together (worker mode requires both: the bound tenant and where to resolve its secrets)",
    });
  });
});

describe("parseOnboardingConfig — the keys agent onboarding reads (ADR-0109)", () => {
  const ONBOARDING_ENV = {
    AGENT_CLIENT_MAP: '{"dag-a":"agent-a"}',
    AGENT_CLIENT_SCOPES: '{"agent-a":["msgraph:mail.send"]}',
    ENTRA_TENANT_ID: "3F6C1A52-8D4E-4B7A-9C21-5E0D7F8A9B10",
    ENTRA_IDENTITY_MODEL: "app-registration",
    ENTRA_AGENT_IDENTITIES: '{"agent-a":"a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d"}',
    DELEGATED_CLIENT_APPS: "c0ffee00-1234-4abc-8def-0123456789ab",
    DELEGATED_SCOPE: "access_agent",
    CAPABILITY_AUTHORITY: '{"msgraph:mail.send":{"authority":"delegated","permissions":["Mail.Send"]}}',
  };

  it("parses each key with the host's own field parser, needing none of the host's required keys", () => {
    const parsed = unwrap(hostConfig.parseOnboardingConfig(ONBOARDING_ENV));
    const host = unwrap(parseHostConfig({ ...baseEnv(), ...ONBOARDING_ENV }));
    for (const key of Object.keys(ONBOARDING_ENV) as (keyof typeof ONBOARDING_ENV)[]) expect(parsed[key]).toEqual(host[key]);
  });

  it("never reads a secret: a malformed custody key or realm credential does not stop onboarding", () => {
    const parsed = hostConfig.parseOnboardingConfig({ ...ONBOARDING_ENV, DELEGATED_CUSTODY_KEYS: "{bad", KEYCLOAK_AGENT_CLIENT_CREDENTIALS: "{bad" });
    expect(parsed.ok).toBe(true);
    expect(Object.keys(unwrap(parsed))).not.toContain("DELEGATED_CUSTODY_KEYS");
  });

  it("a malformed key is refused config-invalid naming the key, never its value", () => {
    const refused = hostConfig.parseOnboardingConfig({ ...ONBOARDING_ENV, DELEGATED_CLIENT_APPS: "not-a-guid-secretish" });
    expect(refused.ok).toBe(false);
    const message = refused.ok ? "" : refused.error.kind === "config-invalid" ? refused.error.message : "";
    expect(message).toContain("DELEGATED_CLIENT_APPS");
    expect(message.includes("not-a-guid-secretish")).toBe(false);
  });
});
