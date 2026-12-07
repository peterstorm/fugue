/**
 * The live wiring of fugue-onboard-agent (ADR-0109): the environment the
 * Azure CLI is given holds only what it needs, never the host's secrets,
 * though the command runs with the host's whole environment; and that
 * environment is the caller's own when it passes one (an embedder), down to
 * the Azure CLI found on its PATH.
 */

import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { onboardingEnv } from "../domain/__tests__/onboarding-world.js";
import { azureCliEnv, runFugueOnboardAgent } from "../onboard-agent-wiring.js";

describe("azureCliEnv", () => {
  test("passes the CLI's own directories, home, path, locale, proxies and CAs", () => {
    const env = {
      PATH: "/bin",
      HOME: "/home/op",
      LANG: "C.UTF-8",
      LC_ALL: "C",
      XDG_CONFIG_HOME: "/home/op/.config",
      AZURE_CONFIG_DIR: "/home/op/.azure",
      AZURE_EXTENSION_DIR: "/home/op/.azure/ext",
      HTTPS_PROXY: "http://proxy:3128",
      no_proxy: "localhost",
      REQUESTS_CA_BUNDLE: "/etc/ca.pem",
    };
    expect(azureCliEnv(env)).toEqual(env);
  });

  test("withholds every other variable, the host's secrets among them, even under an AZURE_ prefix", () => {
    const secrets = {
      AZURE_OPENAI_API_KEY: "sk-never",
      AZURE_CLIENT_SECRET: "never",
      GRAPH_ACCESS_TOKEN: "eyJ.never",
      DELEGATED_CUSTODY_KEYS: "{}",
      KEYCLOAK_AGENT_CLIENT_CREDENTIALS: "{}",
      REDIS_URL: "redis://:pw@host",
    };
    expect(azureCliEnv({ PATH: "/bin", ...secrets, UNSET: undefined })).toEqual({ PATH: "/bin" });
  });
});

describe("runFugueOnboardAgent", () => {
  const bin = mkdtempSync(join(tmpdir(), "fake-az-"));
  afterAll(() => rmSync(bin, { recursive: true, force: true }));

  test("runs the Azure CLI with the caller's env: the az on its PATH answers, and its token is checked against the host's tenant", async () => {
    // A fake az printing a Graph token from another tenant, and that it saw no host secret.
    const payload = Buffer.from(JSON.stringify({ tid: "11111111-1111-4111-8111-111111111111", aud: "https://graph.microsoft.com", exp: 4102444800 })).toString("base64url");
    writeFileSync(join(bin, "az"), `#!/bin/sh\n[ -z "$DELEGATED_CUSTODY_KEYS" ] || exit 9\necho "e30.${payload}.sig"\n`);
    chmodSync(join(bin, "az"), 0o755);
    const errs: string[] = [];
    const write = process.stderr.write.bind(process.stderr);
    process.stderr.write = (line: string | Uint8Array) => (errs.push(String(line)), true);
    try {
      const code = await runFugueOnboardAgent({
        argv: ["--agent", "fugue-agent-mail"],
        env: { ...onboardingEnv({ delegated: { "msgraph:mail.send": ["Mail.Send"] } }), PATH: `${bin}:/bin:/usr/bin`, DELEGATED_CUSTODY_KEYS: "{}" },
      });
      expect(code).toBe(2);
    } finally {
      process.stderr.write = write;
    }
    expect(errs.join("")).toContain("the token was issued by tenant 11111111-1111-4111-8111-111111111111");
  });
});
