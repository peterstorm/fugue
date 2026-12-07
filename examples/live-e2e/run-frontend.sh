#!/usr/bin/env bash
# run-frontend.sh: serve the reference browser app (examples/delegated-frontend,
# ADR-0110) on the port of the app origin provision-frontend.sh recorded (its
# APP_ORIGIN, default http://localhost:5173), configured from that state,
# proxying the run API to the e2e host. Nothing it passes is secret:
# the browser is a public client.
#
# Env: E2E_STATE, REALM_ISSUER (required); FUGUE_HOST (default
#      http://127.0.0.1:3077), MSAL_FALLBACK (redirect, the default, popup or
#      none), DEFAULT_DAG / DEFAULT_INPUT (the form's first values).
set -euo pipefail
: "${E2E_STATE:?}" "${REALM_ISSUER:?}"
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
FRONTEND_JSON="$E2E_STATE/frontend.json"
[ -s "$FRONTEND_JSON" ] || { echo "run provision-frontend.sh first" >&2; exit 1; }

# A field of a state file, or the script stops naming it (jq -r alone prints "null" for a missing key).
field() { jq -er "$2 // empty" "$1" || { echo "$1 has no $2: run provision-frontend.sh again" >&2; exit 1; }; }
ORIGIN=$(field "$FRONTEND_JSON" .spa.appOrigin)
export KEYCLOAK_URL="${REALM_ISSUER%/realms/*}/" KEYCLOAK_REALM="${REALM_ISSUER##*/realms/}"
KEYCLOAK_CLIENT_ID=$(field "$FRONTEND_JSON" .spa.keycloakClientId); export KEYCLOAK_CLIENT_ID
KEYCLOAK_IDP_HINT=$(field "$FRONTEND_JSON" .spa.idpHint); export KEYCLOAK_IDP_HINT
ENTRA_TENANT_ID=$(field "$E2E_STATE/tenant.json" .tenantId); export ENTRA_TENANT_ID
ENTRA_SPA_CLIENT_ID=$(field "$FRONTEND_JSON" .spa.entraClientId); export ENTRA_SPA_CLIENT_ID
export FUGUE_HOST="${FUGUE_HOST:-http://127.0.0.1:3077}" MSAL_FALLBACK="${MSAL_FALLBACK:-redirect}"
PORT="${ORIGIN##*:}"; export PORT
exec bun "$HERE/../delegated-frontend/server.ts"
