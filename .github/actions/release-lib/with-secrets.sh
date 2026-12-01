#!/usr/bin/env bash
# Runs a command with named values from the product's 1Password Environments, and no other value of them.
#
#   with-secrets.sh <suffix>:<NAME>[=<SOURCE>] ... -- <command...>
#
# <suffix> is ci-release, ci-maintenance or ci-preview. The Environment is <repo>-<suffix>; ENVIRONMENTS_FILE maps its name to its id.
# The command gets SOURCE's value (default NAME) as NAME. README.md owns the contract.
set -euo pipefail

usage() {
  echo "with-secrets: usage: with-secrets.sh <ci-release|ci-maintenance|ci-preview>:<NAME>[=<SOURCE>] ... -- <command...>" >&2
  exit 2
}

specs=()
while [ "$#" -gt 0 ] && [ "$1" != "--" ]; do
  [[ "$1" =~ ^(ci-release|ci-maintenance|ci-preview):[A-Z][A-Z0-9_]*(=[A-Z][A-Z0-9_]*)?$ ]] || usage
  specs+=("$1")
  shift
done
[ "${1:-}" = "--" ] || usage
shift
if [ "$#" -eq 0 ] || [ "${#specs[@]}" -eq 0 ]; then usage; fi

names=()
for spec in "${specs[@]}"; do
  pair="${spec#*:}"
  names+=("${pair%%=*}")
done

if [ -z "${OP_SERVICE_ACCOUNT_TOKEN:-}" ]; then
  # In a GitHub run, an empty token means a missing secret or Environment; a value must not come from elsewhere.
  if [ "${GITHUB_ACTIONS:-}" = "true" ]; then
    echo "with-secrets: OP_SERVICE_ACCOUNT_TOKEN is empty; in GitHub Actions each value must come from 1Password" >&2
    exit 2
  fi
  for name in "${names[@]}"; do
    [ -n "${!name:-}" ] || { echo "with-secrets: $name is not set, and no OP_SERVICE_ACCOUNT_TOKEN reads it from 1Password" >&2; exit 2; }
  done
  exec "$@"
fi

repo="${GITHUB_REPOSITORY:?with-secrets: GITHUB_REPOSITORY must be owner/name}"
repo="${repo#*/}"
map="${ENVIRONMENTS_FILE:?with-secrets: ENVIRONMENTS_FILE must name the product environments.json}"
[ -f "$map" ] || { echo "with-secrets: $map does not exist" >&2; exit 2; }

# A value that the step's own environment holds under a requested name does not count.
for spec in "${specs[@]}"; do
  pair="${spec#*:}"
  unset "${pair%%=*}" "${pair#*=}"
done

# Each value comes from its own Environment through printenv, a binary that no shell function or start-up file changes.
# No other value of an Environment reaches the command, and one Environment cannot answer for another.
declare -A value=()
for spec in "${specs[@]}"; do
  suffix="${spec%%:*}"
  pair="${spec#*:}"
  name="${pair%%=*}"
  source="${pair#*=}"
  id="$(jq -er --arg n "${repo}-${suffix}" '.environments[$n] | strings | select(length > 0)' "$map" 2>/dev/null)" \
    || { echo "with-secrets: $map names no Environment ${repo}-${suffix}" >&2; exit 2; }
  value[$name]="$(op run --no-masking --environment "$id" -- /usr/bin/printenv "$source")" || value[$name]=""
  [ -n "${value[$name]}" ] || {
    echo "with-secrets: $source is empty or absent in 1Password Environment ${repo}-${suffix}, or op could not read it" >&2
    exit 1
  }
done

# The runner masks each value, and the password inside a URL, in the rest of the job's log.
# The lines go to stderr, because some steps send stdout to $GITHUB_OUTPUT.
# The runner decodes %25, %0D and %0A in command data, so the data is encoded first.
mask() {
  local data="${1//%/%25}"
  data="${data//$'\r'/%0D}"
  printf '::add-mask::%s\n' "${data//$'\n'/%0A}" >&2
}
if [ "${GITHUB_ACTIONS:-}" = "true" ]; then
  for name in "${names[@]}"; do
    while IFS= read -r line; do
      [ -z "$line" ] || mask "$line"
    done <<< "${value[$name]}"
    if [[ "${value[$name]}" =~ ^[a-z][a-z0-9+.-]*://[^:/@]*:([^@]+)@ ]]; then
      mask "${BASH_REMATCH[1]}"
    fi
  done
fi

unset OP_SERVICE_ACCOUNT_TOKEN
for name in "${names[@]}"; do export "$name=${value[$name]}"; done
exec "$@"
