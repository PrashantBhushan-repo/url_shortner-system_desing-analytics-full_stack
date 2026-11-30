#!/usr/bin/env bash
# Correctness check: does every redirect that k6 saw (HTTP 302) end up as exactly one click row?
# Optionally restarts the backend gracefully part-way, as a deploy would (tests that the C10 click buffer is flushed).
# Usage (repo root, Git Bash): bash bench/check-click-count.sh [rate=300] [seconds=120] [restart_after_s=60|0]
set -u
RATE=${1:-300}; SECS=${2:-120}; RESTART_AT=${3:-60}
OUT="D:/bench/k6-output/check-click-count-$(date +%Y%m%d-%H%M%S)"; mkdir -p "$OUT"
K6="D:/pburls-tools.S5j6iW/k6-v2.3.0-windows-amd64/k6.exe"
psql() { docker exec -i pburls-bench-db-1 psql -U postgres -d pburls_bench -Atq; }
count() { echo 'select count(*) from "Click";' | psql; }

powershell -ExecutionPolicy Bypass -File bench/reset.ps1 -Stage M 2>&1 | grep "Reset to"
BEFORE=$(count); echo "click rows before: $BEFORE"
STEPS=$(node -e "console.log(Array(Math.ceil($SECS/60)).fill($RATE).join(','))")
"$K6" run -q -e BASE_URL=http://127.0.0.1:8080 -e CODES=D:/bench/codes/codes-M.csv -e RATES="$STEPS" \
  --summary-export "$OUT/summary.json" bench/k6/t1-redirect.js > "$OUT/console.txt" 2>&1 &
K6PID=$!
if [ "$RESTART_AT" -gt 0 ]; then
  sleep "$RESTART_AT"
  echo "$(date +%T) restarting backend (graceful SIGTERM, up to 20 s)"; docker restart -t 20 pburls-bench-backend-1 > /dev/null
  docker logs pburls-bench-backend-1 2>&1 | grep -E "shutting down|flush" | tail -2
fi
wait $K6PID
OK=$(node -e "const m=require('$OUT/summary.json').metrics; console.log(m.checks.passes)")
BAD=$(node -e "const m=require('$OUT/summary.json').metrics; console.log(m.checks.fails)")
echo "k6: $OK redirects returned 302, $BAD did not (requests during the restart fail: expected)"
for i in $(seq 1 60); do
  w=$(docker exec pburls-bench-redis-1 redis-cli llen bull:click-queue:wait); a=$(docker exec pburls-bench-redis-1 redis-cli llen bull:click-queue:active)
  [ "$w" = 0 ] && [ "$a" = 0 ] && break; sleep 2
done
sleep 3
AFTER=$(count); NEW=$((AFTER - BEFORE))
echo "new click rows: $NEW   (302 responses: $OK; difference: $((NEW - OK)))"
echo "failed click jobs: $(docker exec pburls-bench-redis-1 redis-cli zcard bull:click-queue:failed)"
echo "backend log, lost clicks: $(docker logs pburls-bench-backend-1 2>&1 | grep -c 'lost')"
echo 'select coalesce(sum(total_clicks+bot_clicks),0) from "UrlStatsDaily";' | psql | awk -v b=$BEFORE -v n=$NEW '{print "daily rollups added: " $1-b "  (should equal new click rows " n ")"}'
echo 'SELECT count(*) FILTER (WHERE u.clicks_count <> COALESCE(c.n,0)) || '"'"' of '"'"' || count(*) FROM "Url" u LEFT JOIN (SELECT url_id, count(*) n FROM "Click" GROUP BY url_id) c ON c.url_id = u.id;' | psql | awk '{print "links whose stored clicks_count differs from the real count: " $0}'
echo "output: $OUT"
