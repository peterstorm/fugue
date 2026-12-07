/**
 * The token path: how MSAL answered each token request this tab session, as
 * `step:outcome` entries in order (`sso-iframe:ok`, `cache:no_tokens_found`).
 * The page shows it in #token-path and keeps it in session storage across the
 * redirect fallback's reload. Pure.
 */

/** The session storage key the path is kept under. */
export const TOKEN_PATH_KEY = "fugue.token-path";

/** `path` with `step:outcome` appended; an absent or empty path starts with it. */
export const appendStep = (path: string | null, step: string, outcome: string): string =>
  [path, `${step}:${outcome}`].filter((entry): entry is string => entry !== null && entry !== "").join(" ");

/** How a failed MSAL attempt ended: its `errorCode` when it carries one, otherwise `error`. */
export const outcomeOf = (thrown: unknown): string =>
  typeof thrown === "object" && thrown !== null && "errorCode" in thrown ? String(thrown.errorCode) : "error";
