import { describe, expect, test } from "bun:test";
import type { FrameworkError } from "@fuguejs/framework";
import { createMsGraphAdapter, createPathResolvingMsGraphAdapter, driveItemRef, sharePointPathRef } from "../index.js";
import type { FetchLike } from "../index.js";

const BASE = "https://graph.microsoft.com/v1.0";

type Outcome<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: FrameworkError };

const failureMessage = (r: Outcome<unknown>): string => {
  expect(r.ok).toBe(false);
  if (r.ok) return "";
  expect(r.error.kind).toBe("node-crash");
  return r.error.kind === "node-crash" ? r.error.message : "";
};

const bytesResponse = (bytes: Uint8Array): Response => new Response(bytes as unknown as BodyInit, { status: 200 }); // test double: Bun accepts Uint8Array as BodyInit

describe("ms-graph redirect confinement", () => {
  test("metadata refuses a 3xx instead of following it", async () => {
    let calls = 0;
    const fetchImpl: FetchLike = async () => {
      calls += 1;
      return new Response(null, { status: 302, headers: { location: "https://evil.example/meta" } });
    };
    const handle = createMsGraphAdapter({ getAccessToken: async () => "tok", fetchImpl });
    const r = await handle.client.getMetadata(driveItemRef("drive-1", "item-1"));
    expect(calls).toBe(1);
    expect(failureMessage(r)).toContain("Graph refused redirect");
  });

  test.each([
    ["http://storage.example/file", "non-HTTPS"],
    ["https://127.0.0.1/file", "private host"],
    ["https://169.254.169.254/latest/meta-data", "private host"],
    ["https://user:secret@storage.example/file", "credentials"],
    ["http://[::1", "invalid Location"],
  ])("content refuses a redirect to %s", async (location, reason) => {
    let calls = 0;
    const fetchImpl: FetchLike = async () => {
      calls += 1;
      return new Response(null, { status: 302, headers: { location } });
    };
    const handle = createMsGraphAdapter({ getAccessToken: async () => "tok", fetchImpl });
    const r = await handle.client.getContent(driveItemRef("drive-1", "item-1"));
    expect(calls).toBe(1);
    expect(failureMessage(r)).toContain(reason);
  });

  test("content follows one public HTTPS redirect without forwarding the bearer token", async () => {
    const seen: { url: string; init: Parameters<FetchLike>[1] }[] = [];
    const fetchImpl: FetchLike = async (url, init) => {
      seen.push({ url, init });
      if (seen.length === 1) {
        return new Response(null, { status: 302, headers: { location: "https://storage.example/dl?sig=abc" } });
      }
      return bytesResponse(new Uint8Array([1, 2, 3]));
    };
    const handle = createMsGraphAdapter({ getAccessToken: async () => "tok", fetchImpl });
    const r = await handle.client.getContent(driveItemRef("drive-1", "item-1"));
    expect(r.ok).toBe(true);
    if (r.ok) expect(Array.from(r.value)).toEqual([1, 2, 3]);
    expect(seen).toHaveLength(2);
    expect(seen[1]?.url).toBe("https://storage.example/dl?sig=abc");
    expect(seen[1]?.init.headers.Authorization).toBeUndefined();
    expect(seen[1]?.init.redirect).toBe("error");
  });

  test("a chained redirect after the content 302 is refused", async () => {
    const seen: string[] = [];
    const fetchImpl: FetchLike = async (url) => {
      seen.push(url);
      if (seen.length === 1) {
        return new Response(null, { status: 302, headers: { location: "https://storage.example/dl?sig=abc" } });
      }
      return new Response(null, { status: 302, headers: { location: "https://elsewhere.example/x" } });
    };
    const handle = createMsGraphAdapter({ getAccessToken: async () => "tok", fetchImpl });
    const r = await handle.client.getContent(driveItemRef("drive-1", "item-1"));
    expect(seen).toHaveLength(2);
    expect(failureMessage(r)).toContain("chained redirect");
  });
});

describe("path-resolving Graph calls", () => {
  test("resolution fetches refuse redirects", async () => {
    const seen: { url: string; init: Parameters<FetchLike>[1] }[] = [];
    const fetchImpl: FetchLike = async (url, init) => {
      seen.push({ url, init });
      return new Response(null, { status: 302, headers: { location: "https://evil.example/" } });
    };
    const handle = createPathResolvingMsGraphAdapter({ getAccessToken: async () => "tok", fetchImpl });
    const r = await handle.client.getContent(sharePointPathRef({
      siteHostname: "contoso.sharepoint.com",
      sitePath: "/sites/Finance",
      filePath: "/report.xlsx",
    }));
    expect(seen).toHaveLength(1);
    expect(seen[0]?.init.redirect).toBe("error");
    expect(failureMessage(r)).toContain("Graph 302");
  });

  test("IDs are encoded as single path segments and @odata.nextLink pagination is followed", async () => {
    const calls: { url: string; init: Parameters<FetchLike>[1] }[] = [];
    const fetchImpl: FetchLike = async (url, init) => {
      calls.push({ url, init });
      if (url.startsWith(`${BASE}/sites/contoso.sharepoint.com:/sites/Finance`)) return Response.json({ id: "site/1" });
      if (url === `${BASE}/sites/site%2F1/drive/root`) {
        return Response.json({ id: "root id", parentReference: { driveId: "drv/1" } });
      }
      if (url.startsWith(`${BASE}/drives/drv%2F1/items/root%20id/children?`)) {
        if (!new URL(url).searchParams.has("$skiptoken")) {
          return Response.json({
            value: [],
            "@odata.nextLink": `${BASE}/drives/drv%2F1/items/root%20id/children?$skiptoken=2`,
          });
        }
        return Response.json({ value: [{ name: "report.xlsx", id: "item/1", size: 12 }] });
      }
      if (url === `${BASE}/drives/drv%2F1/items/item%2F1`) {
        return Response.json({
          id: "item/1",
          name: "report.xlsx",
          size: 12,
          lastModifiedDateTime: "2027-01-01T00:00:00Z",
          file: { mimeType: "application/pdf" },
        });
      }
      return new Response(`unexpected ${url}`, { status: 500 });
    };

    const handle = createPathResolvingMsGraphAdapter({ getAccessToken: async () => "tok", fetchImpl });
    const r = await handle.client.getMetadata(sharePointPathRef({
      siteHostname: "contoso.sharepoint.com",
      sitePath: "/sites/Finance",
      filePath: "/report.xlsx",
    }));
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.value.name).toBe("report.xlsx");
    expect(calls.some((c) => c.url.includes("/drives/drv%2F1/items/root%20id/children?$skiptoken=2"))).toBe(true);
    expect(calls.some((c) => c.url === `${BASE}/drives/drv%2F1/items/item%2F1`)).toBe(true);
    const resolutionCalls = calls.filter((c) => !c.url.endsWith("/items/item%2F1"));
    for (const c of resolutionCalls) expect(c.init.redirect).toBe("error");
  });

  test("a nextLink outside the configured Graph base is refused without fetching it", async () => {
    const seen: string[] = [];
    const fetchImpl: FetchLike = async (url) => {
      seen.push(url);
      if (url.startsWith(`${BASE}/sites/contoso.sharepoint.com:/sites/Finance`)) return Response.json({ id: "site-1" });
      if (url === `${BASE}/sites/site-1/drive/root`) {
        return Response.json({ id: "root-1", parentReference: { driveId: "drv-1" } });
      }
      return Response.json({ value: [], "@odata.nextLink": "https://evil.example/v1.0/drives/drv-1/items/root-1/children" });
    };
    const handle = createPathResolvingMsGraphAdapter({ getAccessToken: async () => "tok", fetchImpl });
    const r = await handle.client.getMetadata(sharePointPathRef({
      siteHostname: "contoso.sharepoint.com",
      sitePath: "/sites/Finance",
      filePath: "/report.xlsx",
    }));
    expect(seen).toHaveLength(3);
    expect(seen.some((u) => u.startsWith("https://evil.example"))).toBe(false);
    expect(failureMessage(r)).toContain("outside the configured Graph base");
  });

  test("listFolder accumulates pages and refuses a nextLink outside the base", async () => {
    let calls = 0;
    const fetchImpl: FetchLike = async (url) => {
      calls += 1;
      if (url.startsWith(`${BASE}/sites/contoso.sharepoint.com:/sites/Finance`)) return Response.json({ id: "site-1" });
      if (url === `${BASE}/sites/site-1/drive/root`) {
        return Response.json({ id: "root-1", parentReference: { driveId: "drv-1" } });
      }
      if (!new URL(url).searchParams.has("$skiptoken")) {
        return Response.json({
          value: [{ name: "a.xlsx", size: 1 }],
          "@odata.nextLink": `${BASE}/drives/drv-1/items/root-1/children?$skiptoken=2`,
        });
      }
      return Response.json({ value: [{ name: "b.xlsx", size: 2 }] });
    };
    const handle = createPathResolvingMsGraphAdapter({ getAccessToken: async () => "tok", fetchImpl });
    const r = await handle.listFolder("contoso.sharepoint.com", "/sites/Finance", "");
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.value).toEqual([{ name: "a.xlsx", sizeBytes: 1 }, { name: "b.xlsx", sizeBytes: 2 }]);
    expect(calls).toBe(4);

    const hostile = createPathResolvingMsGraphAdapter({
      getAccessToken: async () => "tok",
      fetchImpl: async (url) => {
        if (url.startsWith(`${BASE}/sites/contoso.sharepoint.com:/sites/Finance`)) return Response.json({ id: "site-1" });
        if (url === `${BASE}/sites/site-1/drive/root`) {
          return Response.json({ id: "root-1", parentReference: { driveId: "drv-1" } });
        }
        return Response.json({ value: [], "@odata.nextLink": "https://evil.example/v1.0/drives/other/items/x/children" });
      },
    });
    const bad = await hostile.listFolder("contoso.sharepoint.com", "/sites/Finance", "");
    expect(failureMessage(bad)).toContain("outside the configured Graph base");
  });
});
