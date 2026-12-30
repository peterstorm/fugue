/** Preloaded into a host under test: sends its Bot API calls to the local Telegram of `verify-telegram.ts` instead. */

const local = process.env["SMOKE_TELEGRAM_URL"];
if (local === undefined) throw new Error("SMOKE_TELEGRAM_URL is required");

const realFetch = globalThis.fetch;
globalThis.fetch = Object.assign(
  (input: string | URL | Request, init?: RequestInit) =>
    typeof input === "string" && input.startsWith("https://api.telegram.org/")
      ? realFetch(input.replace("https://api.telegram.org", local), init)
      : realFetch(input, init),
  { preconnect: realFetch.preconnect },
);
