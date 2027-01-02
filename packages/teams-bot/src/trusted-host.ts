/**
 * Bot Framework `serviceUrl` allowlist: the connector POSTs to the inbound
 * `serviceUrl` with an app-only bearer token, so only `https` to a known Bot
 * Framework / Teams host is trusted. By default the Microsoft suffix allowlist
 * is used; a deployment can pass an exact host allowlist instead.
 */

const DEFAULT_TRUSTED_SUFFIXES = [
  ".botframework.com",
  ".skype.com",
  ".smba.trafficmanager.net",
] as const;
const DEFAULT_TRUSTED_EXACT = new Set(["smba.trafficmanager.net"]);

export interface BotServiceUrlOptions {
  /** Exact host names (lower-case DNS names) to trust instead of the Microsoft suffix list. */
  readonly allowedHosts?: readonly string[] | undefined;
}

/** A configured exact-host allowlist: `https` and the default port only. */
export const parseBotServiceUrlAllowlist = (
  hosts: readonly string[],
): { readonly ok: true; readonly value: readonly string[] } | { readonly ok: false; readonly error: "empty-allowlist" | "invalid-host" } => {
  if (hosts.length === 0) return { ok: false, error: "empty-allowlist" };
  const normalized = hosts.map((host) => host.trim().toLowerCase());
  const valid = normalized.every((host) => /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*$/.test(host));
  return valid ? { ok: true, value: [...new Set(normalized)] } : { ok: false, error: "invalid-host" };
};

export const isTrustedBotServiceUrl = (serviceUrl: string, options?: BotServiceUrlOptions): boolean => {
  let url: URL;
  try {
    url = new URL(serviceUrl);
  } catch {
    // unread-failure: an unparseable URL is not a trusted Bot Framework host
    return false;
  }
  if (url.protocol !== "https:") return false;
  const host = url.hostname.toLowerCase();
  if (options?.allowedHosts !== undefined) {
    return options.allowedHosts.some((allowed) => allowed.toLowerCase() === host);
  }
  if (DEFAULT_TRUSTED_EXACT.has(host)) return true;
  return DEFAULT_TRUSTED_SUFFIXES.some((suffix) => host.endsWith(suffix));
};
