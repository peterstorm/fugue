#!/usr/bin/env bash
# Observability smoke: boot a host with MLflow and Azure AI Foundry as trace
# backends, run one LLM-bearing DAG, stop the host (it drains on SIGTERM), and
# check the run's trace, domain events and metrics arrived in both.
#
#   with-secrets azure-foundry -- bun run observability:smoke
#
# Needs: AZURE_OPENAI_* for the DAG's model call and podman for MLflow and
# Redis; with foundry selected, also APPLICATIONINSIGHTS_CONNECTION_STRING and
# `az login` for the Application Insights query.
# OBSERVABILITY_TRACE_BACKENDS=foundry (or mlflow) checks one backend.
#
# The host's "Tracing on" and "Observability shutdown" log messages are part of
# this script's contract; the host's tests pin both.
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"

PORT="${PORT:-3311}"
REDIS_PORT="${REDIS_PORT:-6390}"
export SMOKE_BASE_URL="http://localhost:${PORT}"
export ADMIN_TOKEN="${ADMIN_TOKEN:-observability-smoke-admin-0123456789}"
export OBSERVABILITY_TRACE_BACKENDS="${OBSERVABILITY_TRACE_BACKENDS:-mlflow,foundry}"
export MLFLOW_TRACKING_URI="${MLFLOW_TRACKING_URI:-http://localhost:5000}"

# The backend list as the smoke's TypeScript parser reads it (the same grammar
# the host enforces): one source of truth instead of a bash re-tokenisation.
BACKENDS="$(cd "$HERE" && bun smoke.ts backends)" || exit 1
selected() { [[ " $BACKENDS " == *" $1 "* ]]; }

: "${AZURE_OPENAI_ENDPOINT:?run under: with-secrets azure-foundry -- bun run observability:smoke}"
if selected foundry; then
  : "${APPLICATIONINSIGHTS_CONNECTION_STRING:?foundry is selected: run under with-secrets azure-foundry -- bun run observability:smoke}"
  command -v az >/dev/null || { echo "✖ az is required for the foundry check (it is in the nix dev shell); then az login"; exit 1; }
fi

# --- Host env -----------------------------------------------------------------
export PORT
export REDIS_URL="redis://localhost:${REDIS_PORT}"
export DAGS_LOCAL_PATH="$HERE"
export DAGS_REPO_URL="local-observability-smoke"
export LLM_PROVIDER=azure
export TRACE_CONTENT="${TRACE_CONTENT:-pii-scrubbed}"

SMOKE_TMP="$(mktemp -d)"
HOST_LOG="$SMOKE_TMP/host.log"
STARTED_REDIS=""
STARTED_MLFLOW=""
HOST_PID=""

cleanup() {
  [[ -n "$HOST_PID" ]] && kill "$HOST_PID" 2>/dev/null || true
  [[ -n "$STARTED_REDIS" ]] && podman stop "$STARTED_REDIS" >/dev/null 2>&1 || true
  [[ -n "$STARTED_MLFLOW" ]] && podman-compose -f "$ROOT/infra/compose.yaml" stop mlflow >/dev/null 2>&1 || true
  rm -rf "$SMOKE_TMP"
}
trap cleanup EXIT

# Print the host's log, then fail: the log holds the cause, and cleanup removes it.
fail_with_host_log() {
  echo "✖ $1 — host log:"
  cat "$HOST_LOG"
  exit 1
}

mlflow_up() { curl -fsS "$MLFLOW_TRACKING_URI/health" >/dev/null 2>&1; }

# --- 1. MLflow ----------------------------------------------------------------
if selected mlflow; then
  if mlflow_up; then
    echo "• MLflow reachable at $MLFLOW_TRACKING_URI"
  else
    echo "• Starting MLflow (infra/compose.yaml); stopped again on exit…"
    podman-compose -f "$ROOT/infra/compose.yaml" up -d mlflow >/dev/null
    STARTED_MLFLOW="yes"
    for _ in $(seq 1 60); do mlflow_up && break; sleep 2; done
    mlflow_up || { echo "✖ MLflow did not come up"; exit 1; }
  fi
fi

# --- 2. Redis: reuse whatever answers on REDIS_PORT, else a throwaway container
# (REDIS_PORT defaults to 6390 to stay clear of the usual 6379).
if (echo >"/dev/tcp/localhost/${REDIS_PORT}") 2>/dev/null; then
  echo "• Reusing the Redis already answering on ${REDIS_PORT}"
else
  echo "• Starting throwaway Redis on ${REDIS_PORT} (podman)…"
  podman run --rm -d --name fugue-observability-redis -p "127.0.0.1:${REDIS_PORT}:6379" redis:7-alpine >/dev/null
  STARTED_REDIS="fugue-observability-redis"
  sleep 1
fi

# --- 3. Boot the host -----------------------------------------------------------
echo "• Booting fugue host with trace backends [$BACKENDS]…"
# `exec`, so HOST_PID is bun's own pid and the SIGTERM below reaches the host,
# whichever bash runs this (an older bash keeps the subshell as a parent).
( cd "$ROOT" && exec bun packages/host/src/main.ts ) >"$HOST_LOG" 2>&1 &
HOST_PID=$!
for _ in $(seq 1 60); do
  curl -fsS "$SMOKE_BASE_URL/health" >/dev/null 2>&1 && break
  kill -0 "$HOST_PID" 2>/dev/null || fail_with_host_log "The host exited during boot"
  sleep 0.5
done
TRACING_LINE="$(grep '"Tracing on"' "$HOST_LOG" || true)"
[[ -n "$TRACING_LINE" ]] || fail_with_host_log "The host did not turn tracing on"
# A backend whose exporter could not be built is dropped with "Tracing on" still
# logged for the rest; every requested backend must be among the live ones.
for backend in $BACKENDS; do
  [[ "$TRACING_LINE" == *"\"$backend\""* ]] || fail_with_host_log "The host is not tracing to $backend"
done

# --- 4. One run, then a draining shutdown ------------------------------------
SINCE="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
RUN_ID="$(cd "$HERE" && bun smoke.ts run)" || fail_with_host_log "The run failed"
echo "• Stopping the host (SIGTERM drains spans and events)…"
kill -TERM "$HOST_PID" 2>/dev/null || fail_with_host_log "The host had already exited before the drain"
HOST_STATUS=0
wait "$HOST_PID" || HOST_STATUS=$?
HOST_PID=""
# 0 is a clean drain; 143 is 128 + SIGTERM. Anything else is a crash or a failed exit.
if [[ "$HOST_STATUS" -ne 0 && "$HOST_STATUS" -ne 143 ]]; then
  fail_with_host_log "The host exited with status $HOST_STATUS while draining"
fi
if grep -q "Observability shutdown" "$HOST_LOG"; then
  echo "✖ The observability drain reported a failure:"; grep "Observability shutdown" "$HOST_LOG"; exit 1
fi

# --- 5. Verify ------------------------------------------------------------------
( cd "$HERE" && bun smoke.ts verify "$RUN_ID" "$SINCE" ) || fail_with_host_log "Verification failed"
echo "✅ Run $RUN_ID reached [$BACKENDS]"
