set -u
DB=$HOME/.local/share/veneer-pro/veneer-pro.db
while read -r id; do
  t=$(sqlite3 -readonly "$DB" "select turn from james_threads where conversation_id='$id'")
  r=$(printf 'header = "Authorization: Bearer %s"\n' "$VENEER_JAMES_API_KEY" | curl -sS -K - -o /tmp/arch22.json -w '%{http_code}' -X POST -H 'Content-Type: application/json' -H "Idempotency-Key: stale22-20261231-$id" -d "{\"expected_turn\":$t}" "http://127.0.0.1:3100/api/james/threads/$id/archive")
  echo "$id $r $( [ "$r" = 200 ] || head -c 300 /tmp/arch22.json)"
done < out/james-agenda/stale22.txt
rm -f /tmp/arch22.json
