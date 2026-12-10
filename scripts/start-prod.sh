#!/usr/bin/env bash
# Production start on Replit. Run from the workspace root.
set -uo pipefail
cd "$(dirname "$0")/.."

# Node's default heap limit is only ~1/4 of the machine's RAM. The app keeps the whole events
# history in memory, so it ran out of heap (~925 MB) and crashed. Give Node ~75% of the RAM.
mem_kb=$(awk '/MemTotal/ {print $2}' /proc/meminfo)
cg=$(cat /sys/fs/cgroup/memory.max 2>/dev/null || echo max)
if [ "$cg" != "max" ] && [ -n "$cg" ]; then
  cg_kb=$((cg / 1024))
  if [ "$cg_kb" -lt "$mem_kb" ]; then mem_kb=$cg_kb; fi
fi
heap_mb=$((mem_kb * 3 / 4 / 1024))
export NODE_OPTIONS="--max-old-space-size=${heap_mb} ${NODE_OPTIONS:-}"
echo "[start-prod] machine memory $((mem_kb / 1024)) MB, Node heap limit ${heap_mb} MB"

export AUTH_URL="${AUTH_URL:-https://${REPLIT_DOMAINS%%,*}}"
# Run the app, and start it again if it exits (e.g. the memory guard in src/instrumentation.ts stops it
# before it would hang). Each restart is logged; a short pause avoids a tight loop if it fails at once.
while true; do
  npm start || true
  echo "[start-prod] app exited, starting it again in 3 s"
  sleep 3
done
