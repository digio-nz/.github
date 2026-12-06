#!/usr/bin/env bash
set -euo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
SCRIPT="$DIR/codespace-secrets.sh"
TEST_DIR="$(mktemp -d)"
trap 'rm -rf "$TEST_DIR"' EXIT
fail() { echo "FAIL: $*" >&2; exit 1; }

mkdir -p "$TEST_DIR/bin"
# Prints a value for each reference of the script. OP_EMPTY names a reference that has an empty value, OP_FAIL one that op cannot read.
cat > "$TEST_DIR/bin/op" <<'STUB'
#!/usr/bin/env bash
[ "$1" = read ] || { echo "unexpected op call: $*" >&2; exit 99; }
[ "$2" != "${OP_FAIL:-}" ] || { echo "stub op error" >&2; exit 1; }
[ "$2" != "${OP_EMPTY:-}" ] || exit 0
case "$2" in
  "op://Digio devs/TS_AUTH_KEY/credential") echo value-of-tailnet-key ;;
  "op://workbench/DIGIO_HISTORY_DATABASE_URL/credential") echo value-of-history-url ;;
  *) echo "stub op: unknown reference $2" >&2; exit 1 ;;
esac
STUB
# Records each call with the value it read on stdin.
cat > "$TEST_DIR/bin/gh" <<'STUB'
#!/usr/bin/env bash
[ "${GH_FAIL:-0}" != 1 ] || { echo "stub gh error" >&2; exit 1; }
printf '%s | %s\n' "$*" "$(cat)" >> "$GH_CALLS"
STUB
chmod +x "$TEST_DIR/bin/op" "$TEST_DIR/bin/gh"
export PATH="$TEST_DIR/bin:$PATH" GH_CALLS="$TEST_DIR/calls"

: > "$GH_CALLS"
out="$(bash "$SCRIPT" 2>&1)" || fail "a good copy failed: $out"
grep -Fxq "secret set TS_AUTH_KEY --app codespaces --org digio-nz --repos digio-nz/.github | value-of-tailnet-key" "$GH_CALLS" \
  || fail "TS_AUTH_KEY did not reach the Codespaces secret of the org for digio-nz/.github: $(cat "$GH_CALLS")"
grep -Fxq "secret set DIGIO_HISTORY_DATABASE_URL --app codespaces --org digio-nz --repos digio-nz/.github | value-of-history-url" "$GH_CALLS" \
  || fail "DIGIO_HISTORY_DATABASE_URL did not reach the Codespaces secret of the org for digio-nz/.github: $(cat "$GH_CALLS")"
! grep -Fq value-of <<< "$out" || fail "the script printed a value: $out"
grep -Fq "codespace-secrets: TS_AUTH_KEY now holds op://Digio devs/TS_AUTH_KEY/credential, for digio-nz/.github" <<< "$out" \
  || fail "the copy was not reported: $out"

: > "$GH_CALLS"
if out="$(OP_FAIL="op://Digio devs/TS_AUTH_KEY/credential" bash "$SCRIPT" 2>&1)"; then fail "a failed read returned success"; fi
grep -Fq "FAIL: codespace-secrets: 1Password could not read op://Digio devs/TS_AUTH_KEY/credential" <<< "$out" || fail "the failed read was not named: $out"
[ ! -s "$GH_CALLS" ] || fail "a failed read still wrote a secret: $(cat "$GH_CALLS")"

if out="$(OP_EMPTY="op://workbench/DIGIO_HISTORY_DATABASE_URL/credential" bash "$SCRIPT" 2>&1)"; then fail "an empty value returned success"; fi
grep -Fq "FAIL: codespace-secrets: op://workbench/DIGIO_HISTORY_DATABASE_URL/credential is empty" <<< "$out" || fail "the empty value was not named: $out"
! grep -Fq DIGIO_HISTORY_DATABASE_URL "$GH_CALLS" || fail "an empty value was written"

if out="$(GH_FAIL=1 bash "$SCRIPT" 2>&1)"; then fail "a failed write returned success"; fi
grep -Fq "FAIL: codespace-secrets: gh could not write the Codespaces secret TS_AUTH_KEY of digio-nz; the gh login needs the admin:org scope" <<< "$out" \
  || fail "the failed write was not named: $out"

echo "codespace secrets self-test passed"
