/**
 * The live wiring of fugue-onboard-agent (ADR-0109): the environment the
 * Azure CLI is given holds only what it needs, never the host's secrets,
 * though the command runs with the host's whole environment.
 */

import { describe, expect, test } from "bun:test";
import { azureCliEnv } from "../onboard-agent-wiring.js";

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
