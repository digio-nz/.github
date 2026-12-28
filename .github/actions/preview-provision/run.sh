#!/usr/bin/env bash
# The entry point of the action. README.md owns the contract.
# With a 1Password service account token, the Preview credentials come from the product's <repo>-ci-preview Environment.
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
case "$MODE" in
prepare|execute|cleanup)
  if [[ ! "${ACTION_COMMIT:-}" =~ ^[a-f0-9]{40}$ || "$ACTION_COMMIT" =~ ^0{40}$ ]]; then
    echo "preview-provision: the running action needs a full commit pin" >&2
    exit 2
  fi
  echo "action_commit=$ACTION_COMMIT" >> "$GITHUB_OUTPUT"
  node "$here/authorize.mjs" "$MODE"
  ;;
check|export|list|test) ;;
*)
  echo "preview-provision: Invalid Preview mode" >&2
  exit 2
  ;;
esac

args=("$MODE")
[ -z "${TARGET:-}" ] || args+=("$TARGET")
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
