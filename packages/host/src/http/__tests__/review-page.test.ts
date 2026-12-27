import { describe, expect, it } from "bun:test";
import * as fc from "fast-check";
import { runId } from "@fuguejs/framework";
import { buildReviewPage, bundleFaultOf, configuredReviewPage, reviewPageDocumentOf, reviewPageSettingsOf } from "../review-page.js";

const CLIENT = { issuer: "https://kc.example/realms/fugue", clientId: "review-page" };
const CONFIG = { REVIEW_PAGE_CLIENT_ID: "review-page", REALM_JWT_ISSUER: CLIENT.issuer, HITL_APPROVAL_BASE_URL: "https://fugue.example/base/" };

const inlineOf = (html: string, tag: string): string => html.split(`<${tag}>`)[1]?.split(`</${tag.split(" ")[0]}>`)[0] ?? "";
const sha256 = (text: string): string => `'sha256-${new Bun.CryptoHasher("sha256").update(text).digest("base64")}'`;

describe("reviewPageDocumentOf", () => {
  it("allows exactly the script and style it holds, and calls to this host and the realm", () => {
    const { html, headers } = reviewPageDocumentOf(CLIENT, 'const a = "</script><!--";', "body{}");
    expect(headers).toEqual({
      "Content-Type": "text/html; charset=utf-8",
      "Content-Security-Policy": [
        "default-src 'none'",
        `script-src ${sha256(inlineOf(html, 'script type="module"'))}`,
        `style-src ${sha256("body{}")}`,
        "connect-src 'self' https://kc.example",
        "base-uri 'none'",
        "form-action 'none'",
        "frame-ancestors 'none'",
        "require-trusted-types-for 'script'",
      ].join("; "),
      "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff",
      "Cross-Origin-Opener-Policy": "same-origin",
    });
  });

  it("property: no script text or client id can close its element, and the client reads back unchanged", async () => {
    const hostile = fc.array(fc.constantFrom("</script>", "</SCRIPT ", "<!--", "<script>", '"', "a"), { maxLength: 6 }).map((parts) => parts.join(""));
    const { length } = reviewPageDocumentOf(CLIENT, "", "").html.split(/<\/script/i);
    await fc.assert(fc.property(hostile, hostile, (clientId, script) => {
      const { html } = reviewPageDocumentOf({ ...CLIENT, clientId }, script, "");
      expect(html.split(/<\/script/i)).toHaveLength(length);
      expect(JSON.parse(inlineOf(html, 'script type="application/json" id="realm-client"'))).toEqual({ ...CLIENT, clientId });
    }));
  });
});

describe("the configured page", () => {
  it("bundles the shipped source into one document that loads nothing else", async () => {
    const built = await buildReviewPage(CLIENT);
    if (!built.ok) throw new Error(JSON.stringify(built.error));
    const script = inlineOf(built.value.html, 'script type="module"');
    expect(script.length).toBeGreaterThan(1_000);
    expect(script).not.toMatch(/\bimport\s*[("'{]/);
    expect(script).not.toMatch(/innerHTML|localStorage|document\.cookie/);
  });

  it("a bundle that fails says what failed, not only that it did", async () => {
    const fault = await Bun.build({ entrypoints: ["/no-such-review-page.ts"] }).then(() => undefined, (e: unknown) => e);
    expect(bundleFaultOf(fault)).toContain("no-such-review-page.ts");
    expect(bundleFaultOf(new Error("disk full"))).toBe("disk full");
  });

  it("is there only when configured, and links a run under the public address", async () => {
    expect(await configuredReviewPage({ ...CONFIG, REVIEW_PAGE_CLIENT_ID: undefined })).toEqual({ ok: true, value: {} });
    const settings = reviewPageSettingsOf(CONFIG);
    expect(settings?.client).toEqual(CLIENT);
    expect(settings?.link(runId("run-1"))).toBe("https://fugue.example/base/review?run=run-1");
  });
});
