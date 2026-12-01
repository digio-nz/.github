#!/usr/bin/env bash
# Runs a command with named values from the product's 1Password Environments, and no other value of them.
#
#   with-secrets.sh <suffix>:<NAME>[=<SOURCE>] ... -- <command...>
#
# <suffix> is ci-release or ci-maintenance. The Environment is <repo>-<suffix>; ENVIRONMENTS_FILE maps its name to its id.
# The command gets SOURCE's value (default NAME) as NAME. README.md owns the contract.
set -euo pipefail

usage() {
  echo "with-secrets: usage: with-secrets.sh <ci-release|ci-maintenance>:<NAME>[=<SOURCE>] ... -- <command...>" >&2
  exit 2
}

# One stage runs inside each `op run`. It keeps the values that its own Environment must give, under hidden names,
# then removes every value that op added, so that the next Environment cannot answer for this one.
if [ "${1:-}" = "--stage" ]; then
  pairs="$2"
  shift 3
  for pair in $pairs; do
    name="${pair%%=*}"
    source="${pair#*=}"
    [ -n "${!source:-}" ] || { echo "with-secrets: $source is empty or absent in its 1Password Environment" >&2; exit 1; }
    export "WITH_SECRETS_V_${name}=${!source}"
  done
  for name in $(compgen -e); do
    case "$name" in WITH_SECRETS_* | OP_SERVICE_ACCOUNT_TOKEN) continue ;; esac
    case "$WITH_SECRETS_KEEP" in *" $name "*) ;; *) unset "$name" 2>/dev/null || true ;; esac
  done
  exec "$@"
fi

# The last stage restores the step's own environment, adds the named values, and runs the command.
if [ "${1:-}" = "--finish" ]; then
  shift 2
  declare -A value=()
  for name in $(compgen -e); do
    case "$name" in WITH_SECRETS_V_*) value[${name#WITH_SECRETS_V_}]="${!name}" ;; esac
  done
  snapshot="$WITH_SECRETS_SNAPSHOT"
  for name in $(compgen -e); do unset "$name" 2>/dev/null || true; done
  eval "$snapshot"
  for name in "${!value[@]}"; do export "$name=${value[$name]}"; done
  exec "$@"
fi

specs=()
while [ "$#" -gt 0 ] && [ "$1" != "--" ]; do
  [[ "$1" =~ ^(ci-release|ci-maintenance):[A-Z][A-Z0-9_]*(=[A-Z][A-Z0-9_]*)?$ ]] || usage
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
WITH_SECRETS_SNAPSHOT="$(unset OP_SERVICE_ACCOUNT_TOKEN; export -p)"
WITH_SECRETS_KEEP=" $(compgen -e | tr '\n' ' ') "
export WITH_SECRETS_SNAPSHOT WITH_SECRETS_KEEP

self="${BASH_SOURCE[0]}"
chain=()
for suffix in ci-release ci-maintenance; do
  pairs=""
  for spec in "${specs[@]}"; do
    [ "${spec%%:*}" = "$suffix" ] || continue
    pair="${spec#*:}"
    case "$pair" in *=*) ;; *) pair="$pair=$pair" ;; esac
    pairs="$pairs $pair"
  done
  [ -n "$pairs" ] || continue
  id="$(jq -er --arg n "${repo}-${suffix}" '.environments[$n] | strings | select(length > 0)' "$map" 2>/dev/null)" \
    || { echo "with-secrets: $map names no Environment ${repo}-${suffix}" >&2; exit 2; }
  chain+=(op run --environment "$id" -- bash "$self" --stage "$pairs" --)
done
exec "${chain[@]}" bash "$self" --finish -- "$@"
