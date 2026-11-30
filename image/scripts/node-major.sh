#!/usr/bin/env bash
# node-major: whether image/references/node-major, the organisation's Node major, is the newest LTS major.
#
#   node-major.sh check   compare the pin with the newest LTS release in NODE_INDEX, https://nodejs.org/dist/index.json by default
#
# Exit 0 the pin is the newest LTS major or newer; 1 a newer LTS major is out; 2 the pin is not one major;
# 3 the release list cannot be read.
set -uo pipefail
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
PIN="$DIR/../references/node-major"
INDEX="${NODE_INDEX:-https://nodejs.org/dist/index.json}"

[ "${1:-}" = check ] || { sed -n '2,8p' "$0" | sed 's/^# \{0,1\}//' >&2; exit 2; }
pin="$(cat "$PIN" 2>/dev/null)"
[[ "$pin" =~ ^[0-9]+$ ]] || { echo "node-major: $PIN does not hold one Node major" >&2; exit 2; }
lts="$(curl -fsSL --retry 3 "$INDEX" 2>/dev/null | jq -r '[.[] | select(.lts)][0].version // empty' 2>/dev/null)"
[[ "$lts" =~ ^v([0-9]+)\. ]] || { echo "node-major: cannot read the newest LTS release from $INDEX" >&2; exit 3; }
newest="${BASH_REMATCH[1]}"
if [ "$pin" -ge "$newest" ]; then
  echo "node-major: the pin is Node $pin, and the newest LTS release is $lts. OK."
  exit 0
fi
echo "node-major: Node $newest is the newest LTS major ($lts), and image/references/node-major pins Node $pin."
exit 1
