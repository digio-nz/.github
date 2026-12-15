#!/usr/bin/env bash
# claude-plugins: bring the copy in this home of each plugin that the managed settings of Claude Code turn on to the
# commit that they pin. Claude Code installs a managed plugin at the first session of a home and keeps that copy when the
# pin moves, and its CLI cannot install a managed plugin. A run with each copy at its pin needs no network. Exit 1 and
# name each plugin that is not installed or not at its pin.
set -uo pipefail
settings="${CLAUDE_MANAGED_SETTINGS:-/etc/claude-code/managed-settings.json}"
installed="${CLAUDE_CONFIG_DIR:-$HOME/.claude}/plugins/installed_plugins.json"
fail() { echo "FAIL: claude-plugins: $*" >&2; exit 1; }
last() { printf '%s\n' "$1" | tail -n 1; }

command -v claude >/dev/null || fail "this image has no claude, so no plugin of Claude Code is installed"
plugins="$(jq -er '.enabledPlugins | to_entries[] | select(.value == true) | .key' "$settings" 2>/dev/null)" \
  || fail "$settings turns on no plugin"
pin_of() { jq -er --arg m "${1#*@}" '.extraKnownMarketplaces[$m].source.ref' "$settings" 2>/dev/null; }
# installed_plugins.json is the one place where Claude Code records the commit of a copy.
commit_of() {
  [ -e "$installed" ] || return 0
  jq -r --arg p "$1" '[.plugins[$p][]? | select(.scope == "managed") | .gitCommitSha][0] // empty' "$installed" 2>/dev/null
}
for plugin in $plugins; do
  ref="$(pin_of "$plugin")" || fail "$settings names no commit for the plugin $plugin"
  [[ "$ref" =~ ^[0-9a-f]{40}$ ]] || fail "$settings pins the plugin $plugin at '$ref', which is not a full commit"
  commit_of "$plugin" >/dev/null || fail "cannot read the installed plugins from $installed"
done
off_pin() { for plugin in $plugins; do [ "$(commit_of "$plugin")" = "$(pin_of "$plugin")" ] || echo "$plugin"; done; }
not_installed() { for plugin in $plugins; do [ -n "$(commit_of "$plugin")" ] || echo "$plugin"; done; }

# Only the start of a session brings each managed marketplace to its pin and installs a plugin that the home lacks.
# A command of Claude Code itself makes no model call. In a home with no plugin, the first start clones the
# marketplaces and the second installs the plugins.
start_session() {
  (cd / && CLAUDE_CODE_SYNC_PLUGIN_INSTALL=1 claude -p /reload-plugins --no-session-persistence --setting-sources "" \
    --strict-mcp-config </dev/null 2>&1)
}
faults=0
if [ -n "$(off_pin)" ]; then
  if ! out="$(start_session)" || { [ -n "$(not_installed)" ] && ! out="$(start_session)"; }; then
    echo "FAIL: claude-plugins: a session start of Claude Code failed: $(last "$out")" >&2
    faults=1
  fi
fi

for plugin in $plugins; do
  ref="$(pin_of "$plugin")" commit="$(commit_of "$plugin")" res=""
  if [ -n "$commit" ] && [ "$commit" != "$ref" ]; then
    res="$(claude plugin update "$plugin" --scope managed --json </dev/null 2>/dev/null | tail -n 1)"
    commit="$(commit_of "$plugin")"
  fi
  if [ "$commit" = "$ref" ]; then
    echo "claude-plugins: Claude Code has the ${plugin%@*} plugin at $ref"
    continue
  fi
  faults=1
  if [ -z "$commit" ]; then
    echo "FAIL: claude-plugins: the plugin $plugin is not installed in this home, and its pin is $ref" >&2
  elif [ "$(jq -r '.updateOutcome // empty' <<<"$res" 2>/dev/null)" = up_to_date ]; then
    echo "FAIL: claude-plugins: the plugin $plugin is at $commit, not at its pin $ref. Both commits have the version" \
      "$(jq -r .newVersion <<<"$res"), and claude plugin update keeps a copy of the same version" >&2
  else
    echo "FAIL: claude-plugins: the plugin $plugin is at $commit, not at its pin $ref: $(jq -r '.message // empty' <<<"$res" 2>/dev/null)" >&2
  fi
done
exit "$faults"
