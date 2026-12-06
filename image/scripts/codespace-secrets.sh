#!/usr/bin/env bash
# codespace-secrets.sh: copies the secrets of a Codespace on digio-nz/.github from 1Password to the Codespaces secrets of the org.
# Only digio-nz/.github gets each secret. The script prints no value. Run it again after each rotation of a value below.
# It needs an op that reads each reference, and a gh login with the admin:org scope.
set -uo pipefail
org=digio-nz
repo=digio-nz/.github
fail() { echo "FAIL: codespace-secrets: $*" >&2; exit 1; }

# Each row: the name of the secret, then the 1Password reference of its value.
rows=(
  "TS_AUTH_KEY op://Digio devs/TS_AUTH_KEY/credential"
  "DIGIO_HISTORY_DATABASE_URL op://workbench/DIGIO_HISTORY_DATABASE_URL/credential"
)

for tool in op gh; do command -v "$tool" >/dev/null 2>&1 || fail "$tool is not installed"; done
for row in "${rows[@]}"; do
  name="${row%% *}" ref="${row#* }"
  value="$(op read "$ref" 2>/dev/null)" || fail "1Password could not read $ref"
  [ -n "$value" ] || fail "$ref is empty"
  printf '%s' "$value" | gh secret set "$name" --app codespaces --org "$org" --repos "$repo" >/dev/null \
    || fail "gh could not write the Codespaces secret $name of $org; the gh login needs the admin:org scope"
  echo "codespace-secrets: $name now holds $ref, for $repo"
done
