#!/usr/bin/env bash
# npm-auth: the npm side of the GitHub Packages login, for the workbench.
#
#   npm-auth.sh apply [--npmrc <file>]    add the @digio-nz scope line and the auth line, each once
#
# npm reads a registry token only from an _authToken line in an npmrc. The line holds the variable name
# ${NODE_AUTH_TOKEN}, never a value; node-auth-token.sh, beside this file, sets the variable in each shell. The scope
# line sends @digio-nz packages to GitHub Packages from any directory, as the consumer repos' own .npmrc does.
# The npmrc is --npmrc, else ~/.npmrc. A new file is created with mode 0600. Each line printed names what changed:
# "appended:" or "ok:". post-create.sh runs apply. Exit 0 OK, 1 the npmrc cannot be written, 2 bad usage.
set -uo pipefail

usage() { sed -n '2,4p' "$0" | sed 's/^# \{0,1\}//' >&2; exit 2; }

SCOPE_LINE='@digio-nz:registry=https://npm.pkg.github.com'
# shellcheck disable=SC2016 # the file holds the variable name
AUTH_LINE='//npm.pkg.github.com/:_authToken=${NODE_AUTH_TOKEN}'

mode="${1:-}"
[ $# -gt 0 ] && shift
npmrc="$HOME/.npmrc"
while [ $# -gt 0 ]; do
  case "$1" in
    --npmrc) [ $# -ge 2 ] || usage; npmrc="$2"; shift 2 ;;
    *) usage ;;
  esac
done

ensure_line() {
  if [ -f "$npmrc" ] && grep -qxF -- "$1" "$npmrc"; then
    echo "ok:       $npmrc already has $1"
    return 0
  fi
  # A file with no final newline would glue the new line to its last one.
  if [ -s "$npmrc" ] && [ -n "$(tail -c1 "$npmrc")" ]; then echo >>"$npmrc" || return 1; fi
  ( umask 077; printf '%s\n' "$1" >>"$npmrc" ) || return 1
  echo "appended: $npmrc <- $1"
}

[ "$mode" = apply ] || usage
if ! { ensure_line "$SCOPE_LINE" && ensure_line "$AUTH_LINE"; }; then
  echo "npm-auth: cannot write $npmrc" >&2
  exit 1
fi
