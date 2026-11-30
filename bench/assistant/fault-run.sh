#!/usr/bin/env bash
# B9 fault injection runner (bench stack only). For each scenario: restart the backend with the fault overlay, clear
# the assistant caches, ask the grounded gold subset through the real API, then summarise outcomes from the results
# and the budget ledger. Usage (repo root, Git Bash): bash bench/assistant/fault-run.sh
set -euo pipefail
cd "$(dirname "$0")/../.."
SUBSET=D:/bench/assistant-eval/grounded-subset.json
BASELINE=D:/bench/assistant-eval/20261130-081054-baseline-simulated/results.jsonl
node -e "
const fs=require('fs');const g=JSON.parse(fs.readFileSync('backend/src/assistant/knowledge/evaluation.json','utf8'));
const ok=new Set(fs.readFileSync(process.argv[1],'utf8').trim().split(/\r?\n/).map(l=>JSON.parse(l)).filter(r=>r.code==='GROUNDED_ANSWER').map(r=>r.question));
fs.writeFileSync(process.argv[2],JSON.stringify({cases:g.cases.filter(c=>ok.has(c.question))},null,2));" "$BASELINE" "$SUBSET"

declare -a NAMES=(no-faults error-503-30pct error-503-100pct error-429-30pct timeout-20pct bad-json-30pct)
declare -a FAULTS=('{}' '{"errorRate":0.3,"errorStatus":503}' '{"errorRate":1,"errorStatus":503}' '{"errorRate":0.3,"errorStatus":429}' '{"timeoutRate":0.2}' '{"badJsonRate":0.3}')
for i in "${!NAMES[@]}"; do
  echo "=== ${NAMES[$i]}  ${FAULTS[$i]}"
  ASSISTANT_FAULTS="${FAULTS[$i]}" docker compose -p pburls-bench -f compose.bench.yml -f compose.bench-obs.yml -f bench/assistant/compose.faults.yml \
    --env-file .env.development up -d --no-deps --force-recreate backend >/dev/null 2>&1
  # Clear caches and the bench guest's daily request counter (every scenario asks as the same guest).
  for p in 'assistant:v2:answer:*' 'assistant:v2:qemb:*' 'assistant:v2:{gateway}:daily:*'; do docker exec pburls-bench-redis-1 sh -c "redis-cli --scan --pattern '$p' | xargs -r redis-cli del" >/dev/null; done
  for _ in $(seq 60); do curl -sf http://127.0.0.1:8080/health >/dev/null && break; sleep 1; done
  # Warm-up: the first request after a recreate can hit nginx's stale upstream (502); not counted.
  curl -s -o /dev/null -X POST http://127.0.0.1:8080/api/assistant/v2/stream -H 'content-type: application/json' -d '{"message":"hello"}' || true
  sleep 1
  node bench/assistant/eval-gold.mjs --gold-file "$SUBSET" --runs 2 --label "fault-${NAMES[$i]}" | grep -E '^output:'
done
# Leave the bench backend without faults.
ASSISTANT_FAULTS='{}' docker compose -p pburls-bench -f compose.bench.yml -f compose.bench-obs.yml --env-file .env.development up -d --no-deps --force-recreate backend >/dev/null 2>&1
