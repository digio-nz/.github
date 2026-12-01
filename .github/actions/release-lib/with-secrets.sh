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

specs=()
while [ "$#" -gt 0 ] && [ "$1" != "--" ]; do
  [[ "$1" =~ ^(ci-release|ci-maintenance):[A-Z][A-Z0-9_]*(=[A-Z][A-Z0-9_]*)?$ ]] || usage
  specs+=("$1")
  shift
done
[ "${1:-}" = "--" ] || usage
shift
[ "$#" -gt 0 ] && [ "${#specs[@]}" -gt 0 ] || usage

names=()
sources=()
suffixes=()
for spec in "${specs[@]}"; do
  suffix="${spec%%:*}"
  pair="${spec#*:}"
  names+=("${pair%%=*}")
  sources+=("${pair#*=}")
  [[ " ${suffixes[*]-} " == *" ${suffix} "* ]] || suffixes+=("$suffix")
done

if [ -z "${OP_SERVICE_ACCOUNT_TOKEN:-}" ]; then
  for name in "${names[@]}"; do
    [ -n "${!name:-}" ] || { echo "with-secrets: $name is not set, and no OP_SERVICE_ACCOUNT_TOKEN reads it from 1Password" >&2; exit 2; }
  done
  exec "$@"
fi

repo="${GITHUB_REPOSITORY:?with-secrets: GITHUB_REPOSITORY must be owner/name}"
repo="${repo#*/}"
map="${ENVIRONMENTS_FILE:?with-secrets: ENVIRONMENTS_FILE must name the product environments.json}"
[ -f "$map" ] || { echo "with-secrets: $map does not exist" >&2; exit 2; }
command=()
for suffix in "${suffixes[@]}"; do
  id="$(jq -er --arg n "${repo}-${suffix}" '.environments[$n] | strings | select(length > 0)' "$map" 2>/dev/null)" \
    || { echo "with-secrets: $map names no Environment ${repo}-${suffix}" >&2; exit 2; }
  command+=(op run --environment "$id" --)
done

# The inner shell keeps the variables that existed before op run, and only the named values from 1Password.
for i in "${!names[@]}"; do unset "${names[$i]}" "${sources[$i]}"; done
export WITH_SECRETS_KEEP WITH_SECRETS_PAIRS
WITH_SECRETS_KEEP=" $(compgen -e | tr '\n' ' ') "
WITH_SECRETS_PAIRS="$(for i in "${!names[@]}"; do printf '%s=%s ' "${names[$i]}" "${sources[$i]}"; done)"

# shellcheck disable=SC2016  # the inner shell expands these
exec "${command[@]}" bash -c '
  set -euo pipefail
  keep="$WITH_SECRETS_KEEP"
  declare -A value=()
  for pair in $WITH_SECRETS_PAIRS; do
    name="${pair%%=*}"; source="${pair#*=}"
    [ -n "${!source:-}" ] || { echo "with-secrets: $source is empty or absent in 1Password" >&2; exit 1; }
    value[$name]="${!source}"
  done
  for name in $(compgen -e); do
    case "$keep" in *" $name "*) ;; *) unset "$name" 2>/dev/null || true ;; esac
  done
  unset OP_SERVICE_ACCOUNT_TOKEN WITH_SECRETS_KEEP WITH_SECRETS_PAIRS
  for name in "${!value[@]}"; do export "$name=${value[$name]}"; done
  exec "$@"
' _ "$@"
