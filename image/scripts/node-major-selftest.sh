#!/usr/bin/env bash
# node-major.sh check reports a newer LTS major, passes the pin, and fails loudly when it cannot read the releases.
set -uo pipefail
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
TEST_DIR="$(mktemp -d)"
trap 'rm -rf "$TEST_DIR"' EXIT
fail() { echo "FAIL: $*" >&2; exit 1; }

pin="$(cat "$DIR/../references/node-major")"
index() { printf '%s\n' "$1" > "$TEST_DIR/index.json"; }
run() { NODE_INDEX="file://$TEST_DIR/index.json" bash "$DIR/node-major.sh" check 2>&1; }

index "[{\"version\":\"v$((pin + 1)).0.0\",\"lts\":false},{\"version\":\"v$pin.9.0\",\"lts\":\"Name\"}]"
out="$(run)" || fail "the pin is the newest LTS major, though a newer Current is out: $out"

index "[{\"version\":\"v$((pin + 2)).1.0\",\"lts\":\"Next\"},{\"version\":\"v$pin.9.0\",\"lts\":\"Name\"}]"
out="$(run)"; code=$?
[ "$code" = 1 ] || fail "a newer LTS major exited $code: $out"
[ "$out" = "node-major: Node $((pin + 2)) is the newest LTS major (v$((pin + 2)).1.0), and image/references/node-major pins Node $pin." ] \
  || fail "a newer LTS major said: $out"

index 'not json'
out="$(run)"; code=$?
[ "$code" = 3 ] || fail "an unreadable release list exited $code: $out"

out="$(NODE_INDEX="file://$TEST_DIR/missing.json" bash "$DIR/node-major.sh" check 2>&1)"; code=$?
[ "$code" = 3 ] || fail "a missing release list exited $code: $out"

echo "node-major selftest: OK"
