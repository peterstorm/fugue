#!/usr/bin/env bash
# restart-host.sh: stop the e2e host listening on $PORT (default 3077), flush
# its Redis (so no cached agent token or run survives), start run-host.sh in the
# background with the caller's environment and wait for /health.
# E2E_KEEP_REDIS=1 skips the flush, keeping the Teams channel the bot captured
# (provision-teams-bot.sh) along with every cached token and run.
set -euo pipefail
: "${E2E_STATE:?}" "${REALM_ISSUER:?}"
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PORT="${PORT:-3077}"
REDIS_PORT="${REDIS_PORT:-6406}"

pid=$(ss -ltnpH "sport = :$PORT" | grep -oE 'pid=[0-9]+' | head -1 | cut -d= -f2 || true)
if [ -n "$pid" ]; then
  kill "$pid"
  while kill -0 "$pid" 2>/dev/null; do sleep 0.2; done
fi
[ "${E2E_KEEP_REDIS:-0}" = 1 ] || redis-cli -p "$REDIS_PORT" flushall >/dev/null
: > "$E2E_STATE/host.log"
PORT="$PORT" REDIS_URL="redis://127.0.0.1:$REDIS_PORT" setsid nohup bash "$HERE/run-host.sh" >/dev/null 2>&1 < /dev/null &
for _ in $(seq 1 60); do
  curl -fsS "http://127.0.0.1:$PORT/health" >/dev/null 2>&1 && { echo "host up on $PORT"; exit 0; }
  sleep 1
done
echo "host did not become ready; see $E2E_STATE/host.log" >&2
exit 1
