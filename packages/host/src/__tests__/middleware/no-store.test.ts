/**
 * `withNoStore` (http/middleware/no-store.ts, #59): the supervisor marks every
 * answer `no-store`, proxied worker responses included. Those can carry
 * immutable headers under the Fetch standard, so the mark is a copy; these
 * rows pin that a response whose headers refuse an in-place edit is still
 * marked, with its status, headers and body intact, and that the original is
 * left untouched.
 */

import { describe, expect, it } from "bun:test";
import { withNoStore } from "../../http/middleware/no-store.js";

describe("withNoStore (#59)", () => {
  it("marks a response whose headers refuse an in-place edit, keeping its status, headers and body", async () => {
    // The Fetch standard guards a fetched response's headers as immutable
    // (undici enforces it; Bun does not yet), so this one refuses `set` the way
    // a spec-compliant runtime's proxied answer would.
    const proxied = new Response("worker body", { status: 409, headers: { "X-Worker": "w-1" } });
    Object.defineProperty(proxied.headers, "set", {
      value: () => {
        throw new TypeError("Headers are immutable");
      },
    });

    const marked = withNoStore(proxied);

    expect(marked.status).toBe(409);
    expect(marked.headers.get("X-Worker")).toBe("w-1");
    expect(marked.headers.get("Cache-Control")).toBe("no-store");
    expect(await marked.text()).toBe("worker body");
  });

  it("marks a redirect and keeps its Location", () => {
    const marked = withNoStore(Response.redirect("https://example.test/next", 302));

    expect(marked.status).toBe(302);
    expect(marked.headers.get("Location")).toBe("https://example.test/next");
    expect(marked.headers.get("Cache-Control")).toBe("no-store");
  });

  it("keeps a JSON answer's status, headers and body, replaces any caching directive, and leaves the original as it was", async () => {
    const original = Response.json({ runId: "r-1" }, { status: 202, headers: { "Cache-Control": "max-age=60", "X-Run": "r-1" } });

    const marked = withNoStore(original);

    expect(marked.status).toBe(202);
    expect(marked.headers.get("X-Run")).toBe("r-1");
    expect(marked.headers.get("Cache-Control")).toBe("no-store");
    expect(original.headers.get("Cache-Control")).toBe("max-age=60");
    expect(await marked.json()).toEqual({ runId: "r-1" });
  });
});
