#!/usr/bin/env bash
# test-agent-run.sh: run full browser tests on the bench for some hours, one person and one round at a time, and keep each record.
#
#   test-agent-run.sh <product> <address> <hours> [<feature to skip>]
#
# Run it on the host of the bench, with docker and jq. Each run is one Claude Code session in test-agent.
# RESULTS is the folder of the records, by default ~/test-bench/results/<product>-<New Zealand time>.
# ROUNDS stops the runs after that many rounds, before the hours end.
# Each run records its video <run>.webm in test-browser, and the runner copies it next to the report.
# Exit 0 when each run gave a report and a video, 1 when a run failed, 2 on bad usage.
set -uo pipefail

usage() { sed -n '2,11p' "$0" | sed 's/^# \{0,1\}//' >&2; exit 2; }
fail() { echo "FAIL: test-agent-run: $*" >&2; exit 1; }

[ $# -ge 3 ] && [ $# -le 4 ] || usage
product="$1" address="$2" hours="$3" skip="${4:-}"
[[ "$hours" =~ ^[1-9][0-9]?$ ]] || { echo "test-agent-run: hours must be a number from 1 to 99, not '$hours'" >&2; exit 2; }
rounds="${ROUNDS:-0}"
[[ "$rounds" =~ ^[0-9]+$ ]] || { echo "test-agent-run: ROUNDS must be a number, not '$rounds'" >&2; exit 2; }
agent="${TEST_AGENT_CONTAINER:-test-bench-test-agent-1}"
browser="${TEST_BROWSER_CONTAINER:-test-bench-test-browser-1}"
skill="/home/vscode/.claude/skills/browser-test/scripts/browser-test.sh"
results="${RESULTS:-$HOME/test-bench/results/$product-$(TZ=Pacific/Auckland date +%Y%m%dT%H%M)}"
# A failed run is often a usage limit of the model, so the next run waits.
pause="${TEST_AGENT_RUN_PAUSE:-300}"

command -v jq >/dev/null || fail "no jq on this host"
for container in "$agent" "$browser"; do
  [ "$(docker inspect -f '{{.State.Running}}' "$container" 2>/dev/null)" = true ] || fail "$container is not running; start the bench first"
done
in_agent() { docker exec -u vscode "$agent" "$@"; }
in_agent bash "$skill" host "$product" "$address" || fail "the plan of $product refuses $address"
people="$(in_agent bash "$skill" people "$product")" || fail "browser-test.sh people $product failed"
mkdir -p "$results" || fail "cannot make $results"
index="$results/index.md"
printf '# %s at %s\n\nStarted %s, for %s hours.%s\n\n| Round | Person | Started | Exit | Video | First line of the report |\n| --- | --- | --- | --- | --- | --- |\n' \
  "$product" "$address" "$(TZ=Pacific/Auckland date +%FT%T%z)" "$hours" "${skip:+ Skips: $skip.}" > "$index"
echo "test-agent-run: records in $results"

verify_selection() {
  if [ -z "${PREVIEW_RECORD:-}" ] && [ -z "${PREVIEW_VERIFY:-}" ]; then return; fi
  if [ ! -s "${PREVIEW_RECORD:-}" ] || [ ! -f "${PREVIEW_VERIFY:-}" ] ||
     ! node "$PREVIEW_VERIFY" verify "$PREVIEW_RECORD" "$product" "$address"; then
    echo "Invalidated. The prepared product or a dependency changed or could not be verified." >> "$index"
    echo "Unverified revisions" > "$results/invalid"
    fail "prepared revisions changed or are unavailable"
  fi
}
revisions=""
prefix=""
if [ -n "${PREVIEW_RECORD:-}" ]; then
  verify_selection
  request="$(jq -er '.id | strings | select(test("^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$"))' "$PREVIEW_RECORD")" || fail "no valid request ID"
  prefix="$request-"
  revisions="$(jq -ec '.revisions' "$PREVIEW_RECORD")" || fail "no prepared revisions"
  echo "Prepared revisions: $revisions"
fi

end=$(( $(date +%s) + hours * 3600 ))
failed=0 round=1 in_a_row=0
while [ "$(date +%s)" -lt "$end" ] && { [ "$rounds" -eq 0 ] || [ "$round" -le "$rounds" ]; }; do
  while IFS= read -r person; do
    [ "$(date +%s)" -lt "$end" ] || break
    name="$prefix$(printf 'r%02d-%s' "$round" "${person%%@*}")"
    task="Use the browser-test skill. Do a full run of $product at $address for the person $person, round $round. The run name is $name."
    [ -z "$skip" ] || task="$task Skip the feature: $skip."
    if [ -n "$revisions" ]; then
      task="$task Limit the run to this journey: ${PREVIEW_JOURNEY:?journey missing}. Prepared revisions: $revisions"
    fi
    verify_selection
    started="$(TZ=Pacific/Auckland date +%FT%T%z)"
    echo "test-agent-run: $started $name"
    in_agent claude -p --output-format stream-json --verbose "$task" < /dev/null > "$results/$name.jsonl" 2> "$results/$name.err"
    code=$?
    verify_selection
    jq -rs '[.[] | select(.type == "result")] | last | .result // empty' "$results/$name.jsonl" > "$results/$name.md" 2>/dev/null
    first="$(grep -m 1 . "$results/$name.md" | tr '|' '/' | cut -c 1-160)"
    video=yes
    docker cp "$browser:/home/browser/data/output/$name.webm" "$results/$name.webm" >/dev/null 2>&1 && [ -s "$results/$name.webm" ] || video=no
    printf '| %s | %s | %s | %s | %s | %s |\n' "$round" "$person" "$started" "$code" "$video" "${first:-no report}" >> "$index"
    if [ "$video" = no ] && [ "$code" -eq 0 ] && [ -n "$first" ]; then
      failed=$((failed + 1))
      echo "FAIL: test-agent-run: $name gave a report and no video $name.webm, so its results have no evidence" >&2
    elif [ "$code" -ne 0 ] || [ -z "$first" ]; then
      failed=$((failed + 1)) in_a_row=$((in_a_row + 1))
      what="with no report"; [ -z "$first" ] || what="after its report"
      echo "FAIL: test-agent-run: $name exited $code $what; see $results/$name.err" >&2
      [ "$in_a_row" -lt 3 ] || { echo "FAIL: test-agent-run: three runs in a row failed, so the runs stop" >&2; break 2; }
      sleep "$pause"
    else
      in_a_row=0
    fi
  done <<<"$people"
  round=$((round + 1))
done

docker cp "$browser:/home/browser/data/output" "$results/browser-output" >/dev/null \
  || { echo "FAIL: test-agent-run: cannot copy the output of $browser" >&2; failed=$((failed + 1)); }
verify_selection
echo "test-agent-run: $((round - 1)) rounds; $failed failed runs; index at $index"
[ "$failed" -eq 0 ]
