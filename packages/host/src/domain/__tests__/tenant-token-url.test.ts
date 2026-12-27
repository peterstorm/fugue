/** A token endpoint at one Entra tenant (ADR-0128): the shared sign-ins and anything unreadable are refused, never thrown on. */

import { describe, expect, it } from "bun:test";
import * as fc from "fast-check";
import { parseTenantTokenUrl } from "../tenant-token-url.js";

const at = (tenant: string): string => `https://login.microsoftonline.com/${tenant}/oauth2/v2.0/token`;
const REFUSED = { ok: false, error: { kind: "not-a-tenant-token-url" } } as const;

describe("parseTenantTokenUrl", () => {
  it.each(["3f2504e0-4f89-41d3-9a0c-0305e82c3301", "3F2504E0-4F89-41D3-9A0C-0305E82C3301", "contoso.onmicrosoft.com"])("accepts the tenant %s, unchanged", (tenant) => {
    expect(parseTenantTokenUrl(at(tenant))).toEqual({ ok: true, value: at(tenant) as never });
  });

  it.each(["common", "organizations", "consumers", "botframework.com", "9188040d-6c67-4c5b-b112-36a304b66dad"])("refuses the shared %s, in any letter case", async (tenant) => {
    await fc.assert(fc.property(fc.mixedCase(fc.constant(tenant)), (spelled) => {
      expect(parseTenantTokenUrl(at(spelled))).toEqual(REFUSED);
    }));
  });

  it.each([
    ["no scheme", "login.microsoftonline.com/contoso.com/oauth2/v2.0/token"],
    ["cleartext", at("contoso.com").replace("https", "http")],
    ["no tenant", "https://login.microsoftonline.com/oauth2/v2.0/token"],
    ["the older endpoint, which takes no scope", "https://login.microsoftonline.com/contoso.com/oauth2/token"],
    ["a tenant that is no domain name", at("contoso..com")],
  ])("refuses %s", (_case, raw) => {
    expect(parseTenantTokenUrl(raw)).toEqual(REFUSED);
  });

  it("never throws", async () => {
    await fc.assert(fc.property(fc.oneof(fc.string(), fc.webUrl()), (raw) => { parseTenantTokenUrl(raw); }));
  });
});
