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

ORIGIN=$(jq -r .spa.appOrigin "$FRONTEND_JSON")
export KEYCLOAK_URL="${REALM_ISSUER%/realms/*}/" KEYCLOAK_REALM="${REALM_ISSUER##*/realms/}"
KEYCLOAK_CLIENT_ID=$(jq -r .spa.keycloakClientId "$FRONTEND_JSON"); export KEYCLOAK_CLIENT_ID
KEYCLOAK_IDP_HINT=$(jq -r .spa.idpHint "$FRONTEND_JSON"); export KEYCLOAK_IDP_HINT
ENTRA_TENANT_ID=$(jq -r .tenantId "$E2E_STATE/tenant.json"); export ENTRA_TENANT_ID
ENTRA_SPA_CLIENT_ID=$(jq -r .spa.entraClientId "$FRONTEND_JSON"); export ENTRA_SPA_CLIENT_ID
export FUGUE_HOST="${FUGUE_HOST:-http://127.0.0.1:3077}" MSAL_FALLBACK="${MSAL_FALLBACK:-redirect}"
PORT="${ORIGIN##*:}"; export PORT
exec bun "$HERE/../delegated-frontend/server.ts"
