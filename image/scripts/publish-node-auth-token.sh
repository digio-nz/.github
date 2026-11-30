# shellcheck shell=bash

# Stage the copy beside the destination so shells can source the helper during startup.
publish_node_auth_token() (
  local source="$1" helper="$2" temporary
  temporary="$(mktemp "$helper.XXXXXX")" || return 1
  trap 'rm -f -- "$temporary"' EXIT
  cp "$source" "$temporary" && [ ! -d "$helper" ] && mv -f "$temporary" "$helper"
)
