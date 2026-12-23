/**
 * The review page's document (ADR-0124): one static page, the same for every
 * run and reader, so it is served before authentication. The browser signs the
 * reviewer in and calls the authenticated `/runs` routes itself.
 */

import { join } from "node:path";
import { err, ok, safeErrorMessage } from "@fuguejs/framework";
import type { Result } from "@fuguejs/framework";
import type { HostConfig } from "../domain/config.js";
import { internalInvariantViolated } from "../domain/host-error.js";
import type { HostError } from "../domain/host-error.js";
import type { ReviewPageLink } from "../hitl/adapters/notification-content.js";
import type { RealmClient } from "../review-page/sign-in.js";

export const REVIEW_PAGE_PATH = "/review";

export interface ReviewPageDocument {
  readonly html: string;
  readonly headers: Readonly<Record<string, string>>;
}

type ReviewPageConfig = Pick<HostConfig, "REVIEW_PAGE_CLIENT_ID" | "REALM_JWT_ISSUER" | "HITL_APPROVAL_BASE_URL">;

/** `undefined` when the page is not configured; a half-configured page refuses the boot (`reviewPageIssues`). */
export const reviewPageSettingsOf = (
  config: ReviewPageConfig,
): { readonly client: RealmClient; readonly link: ReviewPageLink } | undefined => {
  const { REVIEW_PAGE_CLIENT_ID: clientId, REALM_JWT_ISSUER: issuer, HITL_APPROVAL_BASE_URL: base } = config;
  if (clientId === undefined || issuer === undefined || base === undefined) return undefined;
  return {
    client: { issuer, clientId },
    link: (runId) => `${base.replace(/\/+$/, "")}${REVIEW_PAGE_PATH}?${new URLSearchParams({ run: runId })}`,
  };
};

const sourceFile = (name: string): string => join(__dirname, "../review-page", name);

const inlineHash = (text: string): string => `'sha256-${new Bun.CryptoHasher("sha256").update(text).digest("base64")}'`;

/** Only the page's own script and style run, and the page calls only this host and the realm. */
const contentSecurityPolicy = (script: string, style: string, realm: string): string =>
  [
    "default-src 'none'",
    `script-src ${inlineHash(script)}`,
    `style-src ${inlineHash(style)}`,
    `connect-src 'self' ${realm}`,
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
    "require-trusted-types-for 'script'",
  ].join("; ");

export const reviewPageDocumentOf = (client: RealmClient, script: string, style: string): ReviewPageDocument => {
  // Nothing may close its element early.
  const safeScript = script.replace(/<\/(script)/gi, "<\\/$1").replaceAll("<!--", "<\\!--");
  const realmClient = JSON.stringify({ issuer: client.issuer, clientId: client.clientId }).replaceAll("<", "\\u003c");
  return {
    html: `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Review · Fugue</title>
<style>${style}</style>
</head>
<body>
<main><noscript><p>This page needs JavaScript to sign you in.</p></noscript></main>
<script type="application/json" id="realm-client">${realmClient}</script>
<script type="module">${safeScript}</script>
</body>
</html>
`,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Content-Security-Policy": contentSecurityPolicy(safeScript, style, new URL(client.issuer).origin),
      "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff",
      "Cross-Origin-Opener-Policy": "same-origin",
    },
  };
};

/** `Bun.build` rejects with a bare "Bundle failed"; the diagnostics are in `errors`. */
export const bundleFaultOf = (fault: unknown): string => {
  const causes: readonly unknown[] = fault instanceof AggregateError ? fault.errors : [];
  return [fault, ...causes].map(safeErrorMessage).join("; ");
};

/** Bundled once at boot from the shipped source, as the host itself runs from source. */
export const buildReviewPage = async (client: RealmClient): Promise<Result<ReviewPageDocument, HostError>> => {
  try {
    const built = await Bun.build({ entrypoints: [sourceFile("main.ts")], target: "browser", minify: true });
    const [script] = built.outputs;
    if (!built.success || script === undefined) return err(internalInvariantViolated("the review page did not bundle", { logs: built.logs.map(String) }));
    return ok(reviewPageDocumentOf(client, await script.text(), await Bun.file(sourceFile("page.css")).text()));
  } catch (e) {
    return err(internalInvariantViolated(`the review page did not bundle: ${bundleFaultOf(e)}`, {}));
  }
};

/** What the router is handed. */
export interface ServedReviewPage {
  /** Undefined when the review page is not configured. */
  readonly reviewPage?: ReviewPageDocument;
}

export const configuredReviewPage = async (config: ReviewPageConfig): Promise<Result<ServedReviewPage, HostError>> => {
  const settings = reviewPageSettingsOf(config);
  if (settings === undefined) return ok({});
  const built = await buildReviewPage(settings.client);
  return built.ok ? ok({ reviewPage: built.value }) : built;
};

export const reviewPageResponse = ({ html, headers }: ReviewPageDocument): Response => new Response(html, { headers });
