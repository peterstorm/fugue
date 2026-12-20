/**
 * Bot Framework `serviceUrl` allowlist (ADR-0060). The connector POSTs to the
 * inbound `serviceUrl` with an app-only bearer token, and the JWT verifier does
 * not bind it, so a forged `serviceUrl` would exfiltrate the credential (SSRF).
 * Mirrors the Microsoft SDK's trusted-host model: `https` to a known Bot
 * Framework / Teams host only. Teams' is `https://smba.trafficmanager.net/<region>/`.
 */
const TRUSTED_SUFFIXES = [
  ".botframework.com",
  ".skype.com",
  ".smba.trafficmanager.net",
] as const;
const TRUSTED_EXACT = new Set(["smba.trafficmanager.net"]);

export const isTrustedBotServiceUrl = (serviceUrl: string): boolean => {
  let url: URL;
  try {
    url = new URL(serviceUrl);
  } catch {
    return false;
  }
  if (url.protocol !== "https:") return false;
  const host = url.hostname.toLowerCase();
  if (TRUSTED_EXACT.has(host)) return true;
  return TRUSTED_SUFFIXES.some((suffix) => host.endsWith(suffix));
};
