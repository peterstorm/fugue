/**
 * The supervisor's realm-JWT wiring: `REALM_JWKS_URL` is the split-horizon
 * key-fetch override and must reach `createRealmJwtVerifier` in multi-tenant
 * mode, not only the single-tenant host.
 */

import { afterEach, describe, expect, it } from "bun:test";
import { SignJWT, exportJWK, generateKeyPair } from "jose";
import { parseSupervisorConfig } from "../../domain/config.js";
import { formatHostError } from "../../domain/host-error.js";
import { buildAuthDeps } from "../../main-supervisor.js";
import { resolvingTokenStore } from "../fixtures/team-token.js";
import { silentLog } from "../fixtures/supervisor-world.js";

const ISSUER = "https://issuer.example/realms/fugue";
const JWKS_URL = "https://in-cluster.example/realms/fugue/certs";
const realFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = realFetch;
});

describe("main-supervisor buildAuthDeps — split-horizon realm JWKS", () => {
  it("fetches keys from REALM_JWKS_URL while pinning REALM_JWT_ISSUER", async () => {
    const { publicKey, privateKey } = await generateKeyPair("RS256");
    const requested: string[] = [];
    globalThis.fetch = Object.assign(
      async (input: string | URL | Request): Promise<Response> => {
        const url = input instanceof Request ? input.url : String(input);
        requested.push(url);
        if (url !== JWKS_URL) return new Response("not found", { status: 404 });
        return Response.json({ keys: [{ ...(await exportJWK(publicKey)), kid: "k1", alg: "RS256" }] });
      },
      { preconnect: realFetch.preconnect },
    );

    const config = parseSupervisorConfig({
      DAGS_REPO_URL: "https://github.com/test/dags.git",
      REDIS_URL: "redis://127.0.0.1:6379",
      ADMIN_TOKEN: "0123456789abcdef-admin-token",
      LLM_PROVIDER: "openai",
      OPENAI_API_KEY: "sk-test",
      REALM_JWT_ISSUER: ISSUER,
      REALM_JWT_AUDIENCE: "fugue-host",
      REALM_JWKS_URL: JWKS_URL,
    });
    if (!config.ok) throw new Error(formatHostError(config.error));
    const auth = buildAuthDeps(config.value, resolvingTokenStore({}), silentLog);
    expect(auth.realmJwt).toBeDefined();
    const token = await new SignJWT({ teams: ["acme-team"] })
      .setProtectedHeader({ alg: "RS256", kid: "k1" })
      .setIssuer(ISSUER)
      .setAudience("fugue-host")
      .setSubject("user-1")
      .setExpirationTime("5m")
      .sign(privateKey);

    const verified = await auth.realmJwt!.verify(token);
    expect(verified.ok).toBe(true);
    expect(requested).toEqual([JWKS_URL]);
  });
});
