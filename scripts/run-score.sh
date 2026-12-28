#!/bin/bash
# Run score batches in sequence
: "${TOPUP_ADMIN_SECRET:?请配置 TOPUP_ADMIN_SECRET}"
for i in $(seq 1 20); do
  result=$(curl -fsS --max-time 55 -H "x-admin-secret: $TOPUP_ADMIN_SECRET" -H 'Content-Type: application/json' \
    -d '{"step":"score-batch","batchSize":10}' https://topupup.onrender.com/api/sync/step) || exit 1
  progress=$(echo "$result" | python3 -c "import sys,json; d=json.load(sys.stdin); print(f'{d.get(\"progress\",\"?\")} done={d.get(\"done\")}')" 2>&1)
  echo "batch $i: $progress"
  if echo "$result" | grep -q '"done":true'; then echo "ALL DONE!"; break; fi
  sleep 0.5
done
