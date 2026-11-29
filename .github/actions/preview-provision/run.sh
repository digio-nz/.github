#!/usr/bin/env bash
# The entry point of the action. README.md owns the contract.
# With a 1Password service account token, the Preview credentials come from the product's <repo>-ci-preview Environment.
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
args=("$MODE")
[ -z "${SELECTOR:-}" ] || args+=("$SELECTOR")
args+=(--root "$ROOT")

if [ -z "${OP_SERVICE_ACCOUNT_TOKEN:-}" ]; then
  exec node "$here/provision.mjs" "${args[@]}"
fi

name="${GITHUB_REPOSITORY#*/}-ci-preview"
map="$ROOT/scripts/secrets/environments.json"
id="$(node -e '
  const id = (JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).environments ?? {})[process.argv[2]];
  if (typeof id !== "string" || id === "") process.exit(1);
  console.log(id);
' "$map" "$name" 2>/dev/null)" || {
  echo "preview-provision: $map names no Environment $name" >&2
  exit 2
}
# The provisioner must not hold the token that reads 1Password.
exec op run --environment "$id" -- env -u OP_SERVICE_ACCOUNT_TOKEN node "$here/provision.mjs" "${args[@]}"
