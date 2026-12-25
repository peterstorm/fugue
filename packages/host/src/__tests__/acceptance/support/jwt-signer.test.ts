/**
 * Self-test of the JWT signer: its alias kids, its refusal of another
 * signer's token, and a harness fault thrown rather than reported as one.
 */

import { describe, expect, test } from "bun:test";
import { createLocalJWKSet, decodeProtectedHeader, jwtVerify } from "jose";
import { createJwtSigner } from "./jwt-signer.js";
import { unwrap } from "./parse.js";

describe("createJwtSigner", () => {
  test("publishes its one key under its kid and every alias kid, so a token signed under any of them verifies against the JWKS", async () => {
    const signer = await createJwtSigner("main-kid", ["alias-kid"]);
    expect(signer.jwks.keys.map((k) => k.kid)).toEqual(["main-kid", "alias-kid"]);
    for (const key of signer.jwks.keys) expect(key).toMatchObject({ alg: "RS256", use: "sig" });
    expect(new Set(signer.jwks.keys.map((k) => k.n)).size).toBe(1);

    const jwks = createLocalJWKSet({ keys: [...signer.jwks.keys] });
    const underMain = await signer.sign({ sub: "s" });
    const underAlias = await signer.sign({ sub: "s" }, { kid: "alias-kid" });
    expect(decodeProtectedHeader(underMain).kid).toBe("main-kid");
    expect(decodeProtectedHeader(underAlias).kid).toBe("alias-kid");
    expect((await jwtVerify(underMain, jwks)).payload.sub).toBe("s");
    expect((await jwtVerify(underAlias, jwks)).payload.sub).toBe("s");
    expect(unwrap(await signer.verify(underAlias), "verify alias")).toMatchObject({ sub: "s" });

    const unpublished = await signer.sign({ sub: "s" }, { kid: "unpublished-kid" });
    await expect(jwtVerify(unpublished, jwks)).rejects.toThrow();
  });

  test("verify refuses a token another signer signed", async () => {
    const signer = await createJwtSigner("kid");
    const other = await createJwtSigner("kid");
    const verified = await signer.verify(await other.sign({ sub: "s" }));
    expect(verified).toEqual({ ok: false, error: "JWSSignatureVerificationFailed" });
  });

  test("a fault that is no verdict on the token is thrown, never reported as a refused token", async () => {
    const signer = await createJwtSigner("kid");
    const fault = new TypeError("harness fault");
    const broken = new Proxy({}, { getPrototypeOf: () => { throw fault; } }) as unknown as string;
    await expect(signer.verify(broken)).rejects.toBe(fault);
  });
});
