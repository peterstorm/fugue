/**
 * Self-test of the identity token endpoints' scripts (identity-transports.ts):
 * a script answers, rejects or passes a request on, and the request is captured
 * whichever it does.
 */

import { describe, expect, test } from "bun:test";
import { createCredentialLedger } from "./credential-sentinel.js";
import { createIdentityTransports, REALM_ASSERTION_KID } from "./identity-transports.js";
import type { TokenEndpointScript } from "./identity-transports.js";
import { createJwtSigner } from "./jwt-signer.js";

const URL = "https://realm.acceptance.test/token";
const BODY = "grant_type=client_credentials&client_id=agent&scope=entra-exchange";

/** One realm token request under `script`: how it settled, and the fakes that saw it. */
const realmRequest = async (script: TokenEndpointScript) => {
  const signer = await createJwtSigner("realm-key", [REALM_ASSERTION_KID]);
  const fakes = createIdentityTransports({
    ledger: createCredentialLedger(),
    realm: { issuer: "https://realm.acceptance.test", signer },
    entra: { tenants: [], signer },
    script: { realmToken: script },
  });
  const [settled] = await Promise.allSettled([fakes.transports.realmToken.post(URL, BODY)]);
  return { settled, fakes };
};

describe("a scripted token endpoint", () => {
  test.each([
    ["timeout", "TimeoutError"],
    ["network", "TypeError"],
  ] as const)("rejects a request scripted as a %s, as fetch does, having captured it", async (reject, name) => {
    const { settled, fakes } = await realmRequest(() => ({ reject }));
    expect(settled).toMatchObject({ status: "rejected", reason: { name } });
    expect(fakes.requests.realmToken).toHaveLength(1);
    expect(fakes.realmAssertions).toEqual([]);
  });

  test("answers what the script answers, issuing nothing itself", async () => {
    const answer = { status: 503, json: { error: "scripted" } };
    const { settled, fakes } = await realmRequest(() => answer);
    expect(settled).toEqual({ status: "fulfilled", value: answer });
    expect(fakes.realmAssertions).toEqual([]);
  });

  test("a request the script passes on gets the default answer, its assertion listed", async () => {
    const { settled, fakes } = await realmRequest(() => undefined);
    expect(fakes.realmAssertions).toHaveLength(1);
    expect(settled).toMatchObject({ status: "fulfilled", value: { status: 200, json: { access_token: fakes.realmAssertions[0] } } });
  });
});
