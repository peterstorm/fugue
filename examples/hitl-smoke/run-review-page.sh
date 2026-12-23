#!/usr/bin/env bash
#
# Live check of the review page (ADR-0124): a real browser signs in at a throwaway
# Keycloak, reads an output longer than a card, and decides. Everything else is
# run.sh's: Redis, the card receiver and the host.
#
#   bash examples/hitl-smoke/run-review-page.sh
#
# Needs what run.sh needs, docker or podman, and Chrome (CHROME: its path, default
# google-chrome-stable). KEYCLOAK_PORT defaults to 8190; SCREENSHOTS names a
# directory to save each screen in.

set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
KEYCLOAK_PORT="${KEYCLOAK_PORT:-8190}"
KEYCLOAK_IMAGE="${KEYCLOAK_IMAGE:-quay.io/keycloak/keycloak:26.8.2}"
ENGINE="${CONTAINER_ENGINE:-$(command -v docker || command -v podman || true)}"
[[ -n "$ENGINE" ]] || { echo "✖ docker or podman is required (or set CONTAINER_ENGINE)." >&2; exit 1; }
REALM_TMP="$(mktemp -d -t fugue-review-page.XXXXXX)"
KEYCLOAK=""

cleanup() {
  [[ -n "$KEYCLOAK" ]] && "$ENGINE" rm -f "$KEYCLOAK" >/dev/null 2>&1 || true
  rm -rf "$REALM_TMP"
}
trap cleanup EXIT

secret() { head -c 18 /dev/urandom | base64 | tr -d '/+='; }

export PORT="${PORT:-3000}"
export SMOKE_BASE_URL="http://localhost:${PORT}"
SMOKE_REVIEWER_PASSWORD="$(secret)"; export SMOKE_REVIEWER_PASSWORD
SMOKE_OUTSIDER_PASSWORD="$(secret)"; export SMOKE_OUTSIDER_PASSWORD

export REALM_JWT_ISSUER="http://localhost:${KEYCLOAK_PORT}/realms/fugue-smoke"
export REVIEW_PAGE_CLIENT_ID="fugue-review-page"
export HITL_APPROVAL_BASE_URL="$SMOKE_BASE_URL"
export AGENT_CLIENT_MAP='{"approval-demo":"fugue-agent-smoke"}'

bun "$HERE/review-page-realm.ts" > "$REALM_TMP/realm.json"
chmod 644 "$REALM_TMP/realm.json"   # read by the container's own user

echo "• Starting a throwaway Keycloak on ${KEYCLOAK_PORT} …"
KEYCLOAK="$("$ENGINE" run -d -p "127.0.0.1:${KEYCLOAK_PORT}:8080" \
  -v "$REALM_TMP/realm.json:/opt/keycloak/data/import/realm.json:ro" \
  "$KEYCLOAK_IMAGE" start-dev --import-realm)"
for _ in $(seq 1 120); do
  curl -fsS "$REALM_JWT_ISSUER/.well-known/openid-configuration" >/dev/null 2>&1 && break
  sleep 0.5
done
curl -fsS "$REALM_JWT_ISSUER/.well-known/openid-configuration" >/dev/null 2>&1 \
  || { echo "✖ Keycloak did not become ready. Last log lines:"; "$ENGINE" logs --tail 30 "$KEYCLOAK"; exit 1; }

SMOKE_DRIVER="verify-review-page.ts" bash "$HERE/run.sh"
