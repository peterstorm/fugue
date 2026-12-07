/**
 * MSAL's redirect URI page. It hands Entra's answer back and nothing else: to
 * the waiting page for ssoSilent's iframe and a popup, and to the app's own
 * page for the redirect fallback, where handleRedirectPromise reads it.
 */

import { broadcastResponseToMainFrame } from "@azure/msal-browser/redirect-bridge";

void broadcastResponseToMainFrame();
