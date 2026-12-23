#!/usr/bin/env bash
#
# Turnkey HITL smoke test (ADR-0060) — zero Azure / Teams / bot credentials.
#
# Starts (or reuses) Redis, starts a local review-card receiver, boots the fugue
# host with this directory as the local DAG repo and HITL enabled via the webhook
# transport, then drives the full suspend → approve → resume loop (checking the
# review card arrived) and tears everything down.
#
#   bun run hitl:smoke              # from repo root (see root package.json)
#   bash examples/hitl-smoke/run.sh
#
# Override the decision: SMOKE_DECISION=reject bash examples/hitl-smoke/run.sh
# Send the card elsewhere: TEAMS_WEBHOOK_URL=https://webhook.site/<id> bash examples/hitl-smoke/run.sh
#   (no local receiver then, and the smoke cannot check the card arrived)
#
# Needs bun, curl and openssl (all in the nix dev shell), and Redis or podman.

set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
SMOKE_TMP="$(mktemp -d -t fugue-hitl-smoke.XXXXXX)"   # mode 700: holds the receiver's key
HOST_LOG="$(mktemp -t fugue-hitl-host.XXXXXX.log)"           # kept after the run
PORT="${PORT:-3000}"
REDIS_PORT="${REDIS_PORT:-6379}"
HOOK_PORT="${HOOK_PORT:-3443}"

# --- Host env -----------------------------------------------------------------
export PORT
export REDIS_URL="${REDIS_URL:-redis://localhost:${REDIS_PORT}}"
export ADMIN_TOKEN="${ADMIN_TOKEN:-smoke-admin-token-0123456789}"   # >=16 chars
export DAGS_LOCAL_PATH="$HERE"                                       # contains dags/demo/approval/dag.ts
export DAGS_REPO_URL="${DAGS_REPO_URL:-local-smoke}"                # required by schema, ignored in local mode
# The smoke DAG has no LLM node; a placeholder key satisfies config without any network.
export LLM_PROVIDER="${LLM_PROVIDER:-anthropic}"
export ANTHROPIC_API_KEY="${ANTHROPIC_API_KEY:-sk-ant-smoke-placeholder}"

STARTED_REDIS=""
HOST_PID=""
RECEIVER_PID=""

cleanup() {
  [[ -n "$HOST_PID" ]] && kill "$HOST_PID" 2>/dev/null || true
  [[ -n "$RECEIVER_PID" ]] && kill "$RECEIVER_PID" 2>/dev/null || true
  [[ -n "$STARTED_REDIS" ]] && podman stop "$STARTED_REDIS" >/dev/null 2>&1 || true
  rm -rf "$SMOKE_TMP"
}
trap cleanup EXIT

# --- 0. Review-card receiver --------------------------------------------------
# TEAMS_WEBHOOK_URL enables HITL (BullMQ queue + webhook notifier). The host fails
# a review whose card is not delivered (ADR-0060, durable-delivery amendment), and
# posts only to https, so by default the smoke runs webhook-receiver.ts on
# localhost with a throwaway self-signed certificate that the host and the driver
# trust through NODE_EXTRA_CA_CERTS. The certificate and key die with $SMOKE_TMP.
if [[ -z "${TEAMS_WEBHOOK_URL:-}" ]]; then
  command -v openssl >/dev/null || { echo "✖ openssl is required to mint the receiver's certificate (it is in the nix dev shell)."; exit 1; }
  openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 1 -subj /CN=localhost \
    -addext "subjectAltName=DNS:localhost,IP:127.0.0.1" \
    -keyout "$SMOKE_TMP/receiver-key.pem" -out "$SMOKE_TMP/receiver-cert.pem" 2>/dev/null
  # Keep any CA bundle the caller already trusts, plus the receiver's certificate.
  cat ${NODE_EXTRA_CA_CERTS:+"$NODE_EXTRA_CA_CERTS"} "$SMOKE_TMP/receiver-cert.pem" > "$SMOKE_TMP/extra-ca.pem"
  export NODE_EXTRA_CA_CERTS="$SMOKE_TMP/extra-ca.pem"

  echo "• Starting the review-card receiver on https://localhost:${HOOK_PORT} …"
  SMOKE_HOOK_PORT="$HOOK_PORT" SMOKE_TLS_CERT="$SMOKE_TMP/receiver-cert.pem" SMOKE_TLS_KEY="$SMOKE_TMP/receiver-key.pem" \
    bun "$HERE/webhook-receiver.ts" >"$SMOKE_TMP/receiver.log" 2>&1 &
  RECEIVER_PID=$!
  export TEAMS_WEBHOOK_URL="https://localhost:${HOOK_PORT}/hook"
  export SMOKE_RECEIVER_URL="https://localhost:${HOOK_PORT}"
  for _ in $(seq 1 25); do
    curl -fsS --cacert "$SMOKE_TMP/receiver-cert.pem" "$SMOKE_RECEIVER_URL/deliveries" >/dev/null 2>&1 && break
    if ! kill -0 "$RECEIVER_PID" 2>/dev/null; then
      echo "✖ The receiver exited during startup:"; cat "$SMOKE_TMP/receiver.log"; exit 1
    fi
    sleep 0.2
  done
  curl -fsS --cacert "$SMOKE_TMP/receiver-cert.pem" "$SMOKE_RECEIVER_URL/deliveries" >/dev/null 2>&1 \
    || { echo "✖ The receiver did not become ready:"; cat "$SMOKE_TMP/receiver.log"; exit 1; }
else
  echo "• Review cards go to the TEAMS_WEBHOOK_URL you set; the smoke cannot check they arrive."
  unset SMOKE_RECEIVER_URL
fi

# --- 1. Redis -----------------------------------------------------------------
if (echo >"/dev/tcp/localhost/${REDIS_PORT}") 2>/dev/null; then
  echo "• Redis already reachable on ${REDIS_PORT}"
else
  echo "• Starting throwaway Redis on ${REDIS_PORT} (podman)…"
  podman run --rm -d --name fugue-hitl-redis -p "127.0.0.1:${REDIS_PORT}:6379" redis:7-alpine >/dev/null
  STARTED_REDIS="fugue-hitl-redis"
  sleep 1
fi

# --- 2. Boot the host ---------------------------------------------------------
echo "• Booting fugue host (log: $HOST_LOG)…"
( cd "$ROOT" && bun packages/host/src/main.ts ) >"$HOST_LOG" 2>&1 &
HOST_PID=$!

# --- 3. Wait for readiness ----------------------------------------------------
echo "• Waiting for http://localhost:${PORT}/health …"
for _ in $(seq 1 50); do
  if curl -fsS "http://localhost:${PORT}/health" >/dev/null 2>&1; then
    echo "• Host is up."
    break
  fi
  if ! kill -0 "$HOST_PID" 2>/dev/null; then
    echo "✖ Host process exited during startup. Last log lines:"; tail -n 30 "$HOST_LOG"; exit 1
  fi
  sleep 0.4
done

if ! curl -fsS "http://localhost:${PORT}/health" >/dev/null 2>&1; then
  echo "✖ Host did not become ready. Last log lines:"; tail -n 30 "$HOST_LOG"; exit 1
fi

# --- 4. Drive the loop --------------------------------------------------------
SMOKE_BASE_URL="http://localhost:${PORT}" bun "$HERE/${SMOKE_DRIVER:-smoke.ts}"
