#!/usr/bin/env bash
# Observability smoke: boot a host with MLflow and Azure AI Foundry as trace
# backends, run one LLM-bearing DAG, stop the host (it drains on SIGTERM), and
# check the run's trace, domain events and metrics arrived in both.
#
#   with-secrets azure-foundry -- bun run observability:smoke
#
# Needs: the Foundry env (APPLICATIONINSIGHTS_CONNECTION_STRING and
# AZURE_OPENAI_*), `az login` for the Application Insights query, podman for
# MLflow and Redis. OBSERVABILITY_TRACE_BACKENDS=foundry (or mlflow) checks one.
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"

: "${APPLICATIONINSIGHTS_CONNECTION_STRING:?run under: with-secrets azure-foundry -- bun run observability:smoke}"
: "${AZURE_OPENAI_ENDPOINT:?run under: with-secrets azure-foundry -- bun run observability:smoke}"
command -v az >/dev/null || { echo "✖ az is required (it is in the nix dev shell); then az login"; exit 1; }

PORT="${PORT:-3311}"
REDIS_PORT="${REDIS_PORT:-6390}"
export SMOKE_BASE_URL="http://localhost:${PORT}"
export ADMIN_TOKEN="${ADMIN_TOKEN:-observability-smoke-admin-0123456789}"
export OBSERVABILITY_TRACE_BACKENDS="${OBSERVABILITY_TRACE_BACKENDS:-mlflow,foundry}"
export MLFLOW_TRACKING_URI="${MLFLOW_TRACKING_URI:-http://localhost:5000}"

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
HOST_PID=""

cleanup() {
  [[ -n "$HOST_PID" ]] && kill "$HOST_PID" 2>/dev/null || true
  [[ -n "$STARTED_REDIS" ]] && podman stop "$STARTED_REDIS" >/dev/null 2>&1 || true
  rm -rf "$SMOKE_TMP"
}
trap cleanup EXIT

# --- 1. MLflow ----------------------------------------------------------------
if [[ ",$OBSERVABILITY_TRACE_BACKENDS," == *",mlflow,"* ]]; then
  if curl -fsS "$MLFLOW_TRACKING_URI/health" >/dev/null 2>&1; then
    echo "• MLflow reachable at $MLFLOW_TRACKING_URI"
  else
    echo "• Starting MLflow (infra/compose.yaml)…"
    podman-compose -f "$ROOT/infra/compose.yaml" up -d mlflow >/dev/null
    for _ in $(seq 1 60); do curl -fsS "$MLFLOW_TRACKING_URI/health" >/dev/null 2>&1 && break; sleep 2; done
    curl -fsS "$MLFLOW_TRACKING_URI/health" >/dev/null || { echo "✖ MLflow did not come up"; exit 1; }
  fi
fi

# --- 2. Redis (its own, never another project's) ------------------------------
if (echo >"/dev/tcp/localhost/${REDIS_PORT}") 2>/dev/null; then
  echo "• Redis already reachable on ${REDIS_PORT}"
else
  echo "• Starting throwaway Redis on ${REDIS_PORT} (podman)…"
  podman run --rm -d --name fugue-observability-redis -p "127.0.0.1:${REDIS_PORT}:6379" redis:7-alpine >/dev/null
  STARTED_REDIS="fugue-observability-redis"
  sleep 1
fi

# --- 3. Boot the host -----------------------------------------------------------
echo "• Booting fugue host with trace backends [$OBSERVABILITY_TRACE_BACKENDS]…"
( cd "$ROOT" && bun packages/host/src/main.ts ) >"$HOST_LOG" 2>&1 &
HOST_PID=$!
for _ in $(seq 1 60); do
  curl -fsS "$SMOKE_BASE_URL/health" >/dev/null 2>&1 && break
  kill -0 "$HOST_PID" 2>/dev/null || { echo "✖ The host exited during boot:"; cat "$HOST_LOG"; exit 1; }
  sleep 0.5
done
grep -q '"Tracing on"' "$HOST_LOG" || { echo "✖ The host did not turn tracing on:"; cat "$HOST_LOG"; exit 1; }

# --- 4. One run, then a draining shutdown ------------------------------------
SINCE="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
RUN_ID="$(cd "$HERE" && bun smoke.ts run)"
echo "• Stopping the host (SIGTERM drains spans and events)…"
kill -TERM "$HOST_PID"
wait "$HOST_PID" || true
HOST_PID=""
if grep -q "Observability shutdown" "$HOST_LOG"; then
  echo "✖ The observability drain reported a failure:"; grep "Observability shutdown" "$HOST_LOG"; exit 1
fi

# --- 5. Verify ------------------------------------------------------------------
( cd "$HERE" && bun smoke.ts verify "$RUN_ID" "$SINCE" )
echo "✅ Run $RUN_ID reached [$OBSERVABILITY_TRACE_BACKENDS]"
