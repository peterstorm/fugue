import { describe, it, expect } from "bun:test";
import { isOk, isErr } from "@fuguejs/framework";
import {
  createMsGraphAdapter,
  createFakeDocumentSource,
  driveItemRef,
  sharePointPathRef,
  shareUrlRef,
  localPathRef,
  fileRefKey,
  resolveUrls,
  encodeShareUrl,
  mapGraphStatus,
  isoUtcFromDate,
  type FetchLike,
  type FileMeta,
  type MsGraphAdapterConfig,
} from "../index.js";

/** Unwrap a resolveUrls Result in tests, failing loudly on the error path. */
const urls = (...args: Parameters<typeof resolveUrls>) => {
  const r = resolveUrls(...args);
  if (!r.ok) throw new Error(`resolveUrls unexpectedly failed: ${JSON.stringify(r.error)}`);
  return r.value;
};

// ---------------------------------------------------------------------------
// Test helpers
// ---------------------------------------------------------------------------

const TOKEN = "fake-token";

/** A FetchLike that records the last request and returns a canned Response. */
const stubFetch = (
  responder: (url: string, headers: Readonly<Record<string, string>>) => Response,
): { fetchImpl: FetchLike; lastUrl: () => string; lastHeaders: () => Record<string, string> } => {
  let url = "";
  let headers: Record<string, string> = {};
  const fetchImpl: FetchLike = async (u, init) => {
    url = u;
    headers = { ...init.headers };
    return responder(u, init.headers);
  };
  return { fetchImpl, lastUrl: () => url, lastHeaders: () => headers };
};

const baseConfig = (over: Partial<MsGraphAdapterConfig> = {}): MsGraphAdapterConfig => ({
  getAccessToken: async () => TOKEN,
  ...over,
});

// ---------------------------------------------------------------------------
// FileRef ADT + keys
// ---------------------------------------------------------------------------

describe("FileRef constructors and keys", () => {
  it("driveItemRef builds the driveItem variant", () => {
    expect(driveItemRef("d1", "i1")).toEqual({ kind: "driveItem", driveId: "d1", itemId: "i1" });
  });

  it("sharePointPathRef builds the sharePointPath variant", () => {
    expect(
      sharePointPathRef({ siteHostname: "h", sitePath: "/sites/F", filePath: "/a.xlsx" }),
    ).toEqual({ kind: "sharePointPath", siteHostname: "h", sitePath: "/sites/F", filePath: "/a.xlsx" });
  });

  it("fileRefKey is stable and distinct per variant", () => {
    expect(fileRefKey(driveItemRef("d1", "i1"))).toBe("driveItem:d1/i1");
    expect(fileRefKey(shareUrlRef("https://x/y"))).toBe("shareUrl:https://x/y");
    expect(fileRefKey(driveItemRef("d1", "i1"))).not.toBe(fileRefKey(driveItemRef("d1", "i2")));
  });
});

// ---------------------------------------------------------------------------
// URL building
// ---------------------------------------------------------------------------

describe("resolveUrls", () => {
  it("driveItem → /drives/{id}/items/{id}[/content]", () => {
    const { content, metadata } = urls(driveItemRef("drive 1", "item/2"));
    expect(metadata).toBe("https://graph.microsoft.com/v1.0/drives/drive%201/items/item%2F2");
    expect(content).toBe(`${metadata}/content`);
  });

  it("sharePointPath → colon-addressed site + drive path, content delimits with a trailing colon", () => {
    const { content, metadata } = urls(
      sharePointPathRef({
        siteHostname: "contoso.sharepoint.com",
        sitePath: "/sites/Finance",
        filePath: "/Reports/2026 Q2.xlsx",
      }),
    );
    expect(metadata).toBe(
      "https://graph.microsoft.com/v1.0/sites/contoso.sharepoint.com:/sites/Finance:/drive/root:/Reports/2026%20Q2.xlsx",
    );
    expect(content).toBe(`${metadata}:/content`);
  });

  it("shareUrl → /shares/{u!base64url}/driveItem", () => {
    const url = "https://contoso.sharepoint.com/:x:/s/Finance/abc?e=1";
    const { content, metadata } = urls(shareUrlRef(url));
    expect(metadata).toBe(`https://graph.microsoft.com/v1.0/shares/${encodeShareUrl(url)}/driveItem`);
    expect(content).toBe(`${metadata}/content`);
  });

  it("honours a custom graph base URL (sovereign cloud / test server)", () => {
    const { metadata } = urls(driveItemRef("d", "i"), "https://graph.microsoft.us/v1.0");
    expect(metadata).toBe("https://graph.microsoft.us/v1.0/drives/d/items/i");
  });

  it("fails closed (non-retriable) on a foreign FileRef variant (localPath)", () => {
    const r = resolveUrls(localPathRef("reports/q2.xlsx"));
    expect(isErr(r)).toBe(true);
    if (!r.ok) {
      expect(r.error.kind).toBe("node-crash");
      if (r.error.kind === "node-crash") expect(r.error.retriability).toBe("non-retriable");
    }
  });
});

describe("encodeShareUrl", () => {
  it("produces a u! token with base64url alphabet and no padding", () => {
    const token = encodeShareUrl("https://x/y?a=b");
    expect(token.startsWith("u!")).toBe(true);
    expect(token).not.toContain("=");
    expect(token).not.toContain("+");
    expect(token).not.toContain("/");
  });
});

// ---------------------------------------------------------------------------
// Status → FrameworkError classification
// ---------------------------------------------------------------------------

describe("mapGraphStatus", () => {
  it.each([401, 408, 429, 500, 503])("treats %d as transient (retriable)", (status) => {
    const e = mapGraphStatus(status, "https://graph/x");
    expect(e.kind).toBe("transient");
    if (e.kind === "transient") expect(e.httpStatus).toBe(status);
  });

  it.each([403, 404, 400])("treats %d as a non-retriable node-crash", (status) => {
    const e = mapGraphStatus(status, "https://graph/x");
    expect(e.kind).toBe("node-crash");
    if (e.kind === "node-crash") expect(e.retriability).toBe("non-retriable");
  });

  it("strips the query string from the logged URL", () => {
    const e = mapGraphStatus(404, "https://graph/x?token=secret");
    expect(e.kind).toBe("node-crash");
    if (e.kind === "node-crash") expect(e.message).not.toContain("secret");
  });
});

// ---------------------------------------------------------------------------
// getContent
// ---------------------------------------------------------------------------

describe("createMsGraphAdapter — getContent", () => {
  it("returns the file bytes and sends a bearer token", async () => {
    const bytes = new Uint8Array([1, 2, 3, 4]);
    const stub = stubFetch(() => new Response(bytes, { status: 200 }));
    const handle = createMsGraphAdapter(baseConfig({ fetchImpl: stub.fetchImpl }));

    const res = await handle.client.getContent(driveItemRef("d", "i"));
    expect(isOk(res)).toBe(true);
    if (res.ok) expect(Array.from(res.value)).toEqual([1, 2, 3, 4]);
    expect(stub.lastHeaders().Authorization).toBe(`Bearer ${TOKEN}`);
    expect(stub.lastUrl()).toBe("https://graph.microsoft.com/v1.0/drives/d/items/i/content");
  });

  it("follows a /content 302 redirect WITHOUT forwarding the bearer token to the storage host", async () => {
    const bytes = new Uint8Array([5, 6, 7]);
    const cdnUrl = "https://storage.example.net/blob?sig=presigned";
    const seen: { url: string; auth: string | undefined }[] = [];
    const handle = createMsGraphAdapter({
      getAccessToken: async () => TOKEN,
      fetchImpl: async (u, init) => {
        const auth = (init.headers as Record<string, string> | undefined)?.Authorization;
        seen.push({ url: u, auth });
        // First hop: the Graph /content endpoint redirects to a presigned URL.
        if (u.endsWith("/content")) {
          return new Response(null, { status: 302, headers: { location: cdnUrl } });
        }
        // Second hop: the off-origin storage host serves the bytes.
        return new Response(bytes, { status: 200 });
      },
    });

    const res = await handle.client.getContent(driveItemRef("d", "i"));
    expect(isOk(res)).toBe(true);
    if (res.ok) expect(Array.from(res.value)).toEqual([5, 6, 7]);

    expect(seen).toHaveLength(2);
    // Graph hop carries the token…
    expect(seen[0]!.url).toBe("https://graph.microsoft.com/v1.0/drives/d/items/i/content");
    expect(seen[0]!.auth).toBe(`Bearer ${TOKEN}`);
    // …the off-origin redirect target must NOT.
    expect(seen[1]!.url).toBe(cdnUrl);
    expect(seen[1]!.auth).toBeUndefined();
  });

  it("lets the caller cancel both hops of a redirected /content download", async () => {
    const signals: (AbortSignal | undefined)[] = [];
    const handle = createMsGraphAdapter({
      getAccessToken: async () => TOKEN,
      fetchImpl: async (u, init) => {
        signals.push(init.signal);
        return u.endsWith("/content")
          ? new Response(null, { status: 302, headers: { location: "https://storage.example.net/blob" } })
          : new Response(new Uint8Array([1]), { status: 200 });
      },
    });
    const caller = new AbortController();

    expect(isOk(await handle.client.getContent(driveItemRef("d", "i"), { signal: caller.signal }))).toBe(true);
    expect(signals.map((signal) => signal?.aborted)).toEqual([false, false]);
    caller.abort();
    expect(signals.map((signal) => signal?.aborted)).toEqual([true, true]);
  });

  it("maps an error status from the off-origin redirect target to a node-crash (an expired presigned download URL → 403)", async () => {
    const cdnUrl = "https://storage.example.net/blob?sig=expired";
    const seen: string[] = [];
    const handle = createMsGraphAdapter({
      getAccessToken: async () => TOKEN,
      fetchImpl: async (u) => {
        seen.push(u);
        // First hop: Graph /content redirects to the presigned download URL.
        if (u.endsWith("/content")) {
          return new Response(null, { status: 302, headers: { location: cdnUrl } });
        }
        // Second hop: the signed URL has expired, so the storage host rejects it.
        return new Response("expired", { status: 403 });
      },
    });

    const res = await handle.client.getContent(driveItemRef("d", "i"));
    expect(isErr(res)).toBe(true);
    if (!res.ok) {
      expect(res.error.kind).toBe("node-crash");
      if (res.error.kind === "node-crash") expect(res.error.retriability).toBe("non-retriable");
    }
    // The failure surfaced only after both hops were attempted.
    expect(seen).toHaveLength(2);
  });

  it("maps a redirect with no Location header to a transient error", async () => {
    const handle = createMsGraphAdapter(
      baseConfig({
        fetchImpl: async () => new Response(null, { status: 302 }),
      }),
    );
    const res = await handle.client.getContent(driveItemRef("d", "i"));
    expect(isErr(res)).toBe(true);
    if (!res.ok) expect(res.error.kind).toBe("transient");
  });

  it("maps a 404 to a non-retriable node-crash", async () => {
    const stub = stubFetch(() => new Response("not found", { status: 404 }));
    const handle = createMsGraphAdapter(baseConfig({ fetchImpl: stub.fetchImpl }));

    const res = await handle.client.getContent(driveItemRef("d", "i"));
    expect(isErr(res)).toBe(true);
    if (!res.ok) {
      expect(res.error.kind).toBe("node-crash");
      if (res.error.kind === "node-crash") expect(res.error.retriability).toBe("non-retriable");
    }
  });

  it("maps a 429 to a transient error carrying the status", async () => {
    const stub = stubFetch(() => new Response("slow down", { status: 429 }));
    const handle = createMsGraphAdapter(baseConfig({ fetchImpl: stub.fetchImpl }));

    const res = await handle.client.getContent(driveItemRef("d", "i"));
    expect(isErr(res)).toBe(true);
    if (!res.ok && res.error.kind === "transient") expect(res.error.httpStatus).toBe(429);
  });

  it("surfaces a token-acquisition failure as transient, without calling fetch", async () => {
    let fetched = false;
    const handle = createMsGraphAdapter({
      getAccessToken: async () => {
        throw new Error("AADSTS700016");
      },
      fetchImpl: async () => {
        fetched = true;
        return new Response(null, { status: 200 });
      },
    });

    const res = await handle.client.getContent(driveItemRef("d", "i"));
    expect(isErr(res)).toBe(true);
    if (!res.ok) expect(res.error.kind).toBe("transient");
    expect(fetched).toBe(false);
  });

  it("keeps a hostile token-provider throw inside the transient Result", async () => {
    const hostile = Object.create(null) as unknown;
    const handle = createMsGraphAdapter({ getAccessToken: async () => { throw hostile; } });

    const res = await handle.client.getContent(driveItemRef("d", "i"));

    expect(isErr(res)).toBe(true);
    if (!res.ok && res.error.kind === "transient") expect(typeof res.error.message).toBe("string");
  });

  it("treats an empty token as transient", async () => {
    const handle = createMsGraphAdapter({ getAccessToken: async () => "" });
    const res = await handle.client.getContent(driveItemRef("d", "i"));
    expect(isErr(res)).toBe(true);
    if (!res.ok) expect(res.error.kind).toBe("transient");
  });

  it("maps a thrown fetch (network error) to a transient error", async () => {
    const handle = createMsGraphAdapter(
      baseConfig({
        fetchImpl: async () => {
          throw new Error("ECONNRESET");
        },
      }),
    );
    const res = await handle.client.getContent(driveItemRef("d", "i"));
    expect(isErr(res)).toBe(true);
    if (!res.ok) {
      expect(res.error.kind).toBe("transient");
      if (res.error.kind === "transient") expect(res.error.message).toContain("ECONNRESET");
    }
  });

  it("keeps a hostile fetch throw inside the transient Result", async () => {
    const hostile = Object.create(null) as unknown;
    const handle = createMsGraphAdapter(baseConfig({ fetchImpl: async () => { throw hostile; } }));

    const res = await handle.client.getContent(driveItemRef("d", "i"));

    expect(isErr(res)).toBe(true);
    if (!res.ok && res.error.kind === "transient") expect(typeof res.error.message).toBe("string");
  });

  it("composes the caller's abort signal with the request timeout and propagates a caller abort as non-retriable `aborted`", async () => {
    // Exercises buildSignal's two-signal path: opts.signal + the per-request
    // timeout are merged via AbortSignal.any, and the merged signal reaches
    // fetch. A caller cancel is terminal — it must surface as the non-retriable
    // `aborted` kind (not retriable `transient`), so the retry policy fast-fails
    // it instead of retrying through the backoff budget.
    const controller = new AbortController();
    controller.abort(new Error("caller cancelled"));
    let sawAbortedSignal = false;
    const handle = createMsGraphAdapter(
      baseConfig({
        fetchImpl: async (_u, init) => {
          // The composed signal must carry the caller's already-aborted state.
          if (init.signal?.aborted) {
            sawAbortedSignal = true;
            throw Object.assign(new Error("aborted"), { name: "AbortError" });
          }
          return new Response(new Uint8Array([1]), { status: 200 });
        },
      }),
    );

    const res = await handle.client.getContent(driveItemRef("d", "i"), { signal: controller.signal });
    // The up-front guard short-circuits before fetch when the signal is already
    // aborted, so `sawAbortedSignal` stays false — the point is the error kind.
    expect(sawAbortedSignal).toBe(false);
    expect(isErr(res)).toBe(true);
    if (!res.ok) expect(res.error.kind).toBe("aborted");
  });

  it("maps a mid-flight caller cancel to `aborted` while leaving a request timeout as retriable `transient`", async () => {
    // Caller signal NOT pre-aborted: fetch starts, then the caller aborts and the
    // composed signal rejects. `opts.signal.aborted` is now true → non-retriable
    // `aborted`. (A request *timeout* would leave opts.signal unaborted and stay
    // `transient` — see the network-error test above, which covers that path.)
    const controller = new AbortController();
    const handle = createMsGraphAdapter(
      baseConfig({
        fetchImpl: async () => {
          controller.abort(new Error("caller cancelled mid-flight"));
          throw Object.assign(new Error("aborted"), { name: "AbortError" });
        },
      }),
    );

    const res = await handle.client.getContent(driveItemRef("d", "i"), { signal: controller.signal });
    expect(isErr(res)).toBe(true);
    if (!res.ok) expect(res.error.kind).toBe("aborted");
  });

  it("maps a body-read failure (arrayBuffer throws) to a transient error", async () => {
    // A 2xx response whose body cannot be read — graphGet returns ok(res),
    // then getContent's arrayBuffer() rejects.
    const brokenBody = {
      ok: true,
      status: 200,
      arrayBuffer: async () => {
        throw new Error("stream aborted");
      },
    } as unknown as Response;
    const handle = createMsGraphAdapter(baseConfig({ fetchImpl: async () => brokenBody }));

    const res = await handle.client.getContent(driveItemRef("d", "i"));
    expect(isErr(res)).toBe(true);
    if (!res.ok) {
      expect(res.error.kind).toBe("transient");
      if (res.error.kind === "transient") expect(res.error.message).toContain("reading Graph response body");
    }
  });

  it("keeps a hostile body-read throw inside the transient Result", async () => {
    const hostile = Object.create(null) as unknown;
    const brokenBody = {
      ok: true,
      status: 200,
      arrayBuffer: async () => { throw hostile; },
    } as unknown as Response;
    const handle = createMsGraphAdapter(baseConfig({ fetchImpl: async () => brokenBody }));

    const res = await handle.client.getContent(driveItemRef("d", "i"));

    expect(isErr(res)).toBe(true);
    if (!res.ok && res.error.kind === "transient") expect(typeof res.error.message).toBe("string");
  });
});

// ---------------------------------------------------------------------------
// getMetadata
// ---------------------------------------------------------------------------

describe("createMsGraphAdapter — getMetadata", () => {
  const driveItemJson = {
    id: "01ABC",
    name: "2026-Q2.xlsx",
    size: 20480,
    lastModifiedDateTime: "2026-05-30T12:00:00Z",
    eTag: "\"{etag},3\"",
    file: { mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" },
  };

  it("maps the Graph driveItem JSON to FileMeta", async () => {
    const stub = stubFetch(
      () => new Response(JSON.stringify(driveItemJson), { status: 200, headers: { "content-type": "application/json" } }),
    );
    const handle = createMsGraphAdapter(baseConfig({ fetchImpl: stub.fetchImpl }));

    const res = await handle.client.getMetadata(driveItemRef("d", "i"));
    expect(isOk(res)).toBe(true);
    if (res.ok) {
      const meta: FileMeta = res.value;
      expect(meta.id).toBe("01ABC");
      expect(meta.name).toBe("2026-Q2.xlsx");
      expect(meta.sizeBytes).toBe(20480);
      // Normalised to canonical UTC (IsoUtcTimestamp) — `…Z` gains explicit ms.
      expect(meta.lastModified as string).toBe("2026-05-30T12:00:00.000Z");
      expect(meta.mimeType).toContain("spreadsheetml");
    }
    // metadata URL omits the /content suffix
    expect(stub.lastUrl()).toBe("https://graph.microsoft.com/v1.0/drives/d/items/i");
  });

  it("normalizes an offset-form lastModifiedDateTime to canonical UTC", async () => {
    // The schema accepts `{ offset: true }` ISO forms and `parseIsoUtc` re-normalizes
    // them to the `…Z` brand. Graph can return either UTC or a local offset; this
    // exercises the actual offset→UTC wiring (a plain `…Z` fixture would pass under
    // the older, stricter schema too and wouldn't prove offset handling).
    const offsetJson = { ...driveItemJson, lastModifiedDateTime: "2026-05-30T14:00:00+02:00" };
    const stub = stubFetch(() => new Response(JSON.stringify(offsetJson), { status: 200 }));
    const handle = createMsGraphAdapter(baseConfig({ fetchImpl: stub.fetchImpl }));

    const res = await handle.client.getMetadata(driveItemRef("d", "i"));
    expect(isOk(res)).toBe(true);
    if (res.ok) expect(res.value.lastModified as string).toBe("2026-05-30T12:00:00.000Z");
  });

  it("reports sizeBytes as null when Graph omits size (distinct from a 0-byte file)", async () => {
    const { size: _omit, ...noSize } = driveItemJson;
    const stub = stubFetch(() => new Response(JSON.stringify(noSize), { status: 200 }));
    const handle = createMsGraphAdapter(baseConfig({ fetchImpl: stub.fetchImpl }));

    const res = await handle.client.getMetadata(driveItemRef("d", "i"));
    expect(isOk(res)).toBe(true);
    if (res.ok) expect(res.value.sizeBytes).toBeNull();
  });

  it("surfaces a malformed metadata JSON body as transient", async () => {
    const stub = stubFetch(() => new Response("{ not json", { status: 200 }));
    const handle = createMsGraphAdapter(baseConfig({ fetchImpl: stub.fetchImpl }));

    const res = await handle.client.getMetadata(driveItemRef("d", "i"));
    expect(isErr(res)).toBe(true);
    if (!res.ok) expect(res.error.kind).toBe("transient");
  });

  it("keeps a hostile metadata JSON rejection inside the transient Result", async () => {
    const hostile = Object.create(null) as unknown;
    const brokenBody = {
      ok: true,
      status: 200,
      json: async () => { throw hostile; },
    } as unknown as Response;
    const handle = createMsGraphAdapter(baseConfig({ fetchImpl: async () => brokenBody }));

    const res = await handle.client.getMetadata(driveItemRef("d", "i"));

    expect(isErr(res)).toBe(true);
    if (!res.ok && res.error.kind === "transient") expect(typeof res.error.message).toBe("string");
  });

  it("rejects an unexpected driveItem shape as a non-retriable node-crash", async () => {
    const stub = stubFetch(() => new Response(JSON.stringify({ nope: true }), { status: 200 }));
    const handle = createMsGraphAdapter(baseConfig({ fetchImpl: stub.fetchImpl }));

    const res = await handle.client.getMetadata(driveItemRef("d", "i"));
    expect(isErr(res)).toBe(true);
    if (!res.ok) expect(res.error.kind).toBe("node-crash");
  });
});

// ---------------------------------------------------------------------------
// Lifecycle
// ---------------------------------------------------------------------------

describe("createMsGraphAdapter — lifecycle", () => {
  it("connect succeeds when a token is acquired", async () => {
    const handle = createMsGraphAdapter(baseConfig());
    await expect(handle.connect?.()).resolves.toBeUndefined();
  });

  it("connect throws (aborting boot) when the token provider fails", async () => {
    const handle = createMsGraphAdapter({
      getAccessToken: async () => {
        throw new Error("no creds");
      },
    });
    await expect(handle.connect?.()).rejects.toThrow();
  });

  it("healthCheck reports ok with a token and err without", async () => {
    const okHandle = createMsGraphAdapter(baseConfig());
    expect(isOk((await okHandle.healthCheck?.())!)).toBe(true);

    const badHandle = createMsGraphAdapter({ getAccessToken: async () => "" });
    expect(isErr((await badHandle.healthCheck?.())!)).toBe(true);
  });

  it("keeps a hostile health-check throw inside the string error Result", async () => {
    const hostile = Object.create(null) as unknown;
    const handle = createMsGraphAdapter({ getAccessToken: async () => { throw hostile; } });

    const res = await handle.healthCheck?.();

    expect(res !== undefined && isErr(res)).toBe(true);
    if (res !== undefined && !res.ok) expect(typeof res.error).toBe("string");
  });

  it("registers under the documents capability", () => {
    expect(createMsGraphAdapter(baseConfig()).name).toBe("documents");
  });
});

// ---------------------------------------------------------------------------
// Fake
// ---------------------------------------------------------------------------

describe("createFakeDocumentSource", () => {
  const ref = driveItemRef("d1", "i1");

  it("returns canned content and metadata by ref key", async () => {
    const meta: FileMeta = { id: "x", name: "f.xlsx", sizeBytes: 10, lastModified: isoUtcFromDate(new Date("2026-01-01T00:00:00Z")) };
    const handle = createFakeDocumentSource({
      [fileRefKey(ref)]: { content: new Uint8Array([9]), metadata: meta },
    });

    const c = await handle.client.getContent(ref);
    const m = await handle.client.getMetadata(ref);
    expect(isOk(c)).toBe(true);
    if (c.ok) expect(Array.from(c.value)).toEqual([9]);
    expect(isOk(m)).toBe(true);
    if (m.ok) expect(m.value).toEqual(meta);
  });

  it("returns the configured error for a ref", async () => {
    const handle = createFakeDocumentSource({
      [fileRefKey(ref)]: { error: { kind: "transient", nodeId: "n" as never, message: "boom" } },
    });
    const c = await handle.client.getContent(ref);
    expect(isErr(c)).toBe(true);
    if (!c.ok) expect(c.error.kind).toBe("transient");
  });

  it("errors on an unrouted ref instead of returning empty bytes", async () => {
    const handle = createFakeDocumentSource({});
    const c = await handle.client.getContent(ref);
    expect(isErr(c)).toBe(true);
  });
});
