#!/bin/sh
# Run all test files side by side. Prints one line per file, and details for failures.
cd "$(dirname "$0")/.." || exit 1
out=$(mktemp -d)
for f in tests/test_*.py; do
  n=$(basename "$f" .py)
  (uv run pytest -q -p no:cacheprovider "$f" >"$out/$n.log" 2>&1; echo $? >"$out/$n.code") &
done
(node --test tests/web >"$out/web_logic.log" 2>&1; echo $? >"$out/web_logic.code") &
(uv run python tests/web/smoke.py >"$out/web_smoke.log" 2>&1; echo $? >"$out/web_smoke.code") &
wait
bad=0
for c in "$out"/*.code; do
  l="${c%.code}.log"
  if [ "$(cat "$c")" = 0 ]; then echo "$(basename "$l" .log): $(tail -1 "$l")"
  else bad=1; tail -40 "$l"; fi
done
rm -r "$out"
exit $bad
