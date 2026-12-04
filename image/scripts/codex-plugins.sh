#!/usr/bin/env bash
# codex-plugins: install for Codex in this home each plugin that the managed settings of Claude Code turn on, at the
# commit that they pin. Codex has no setting that installs a plugin, so each start runs this script. A run with each
# plugin already at its pin needs no network. Exit 1 and name the fault when a new Codex session does not list the
# skills of a plugin.
set -uo pipefail
settings="${CLAUDE_MANAGED_SETTINGS:-/etc/claude-code/managed-settings.json}"
fail() { echo "FAIL: codex-plugins: $*" >&2; exit 1; }

plugins="$(jq -er '.enabledPlugins | to_entries[] | select(.value == true) | .key' "$settings" 2>/dev/null)" \
  || fail "$settings turns on no plugin"
pinned=()
for plugin in $plugins; do
  name="${plugin%@*}" marketplace="${plugin#*@}"
  source_of() { jq -er --arg m "$marketplace" ".extraKnownMarketplaces[\$m].source.$1" "$settings" 2>/dev/null; }
  { repo="$(source_of repo)" && ref="$(source_of ref)"; } || fail "$settings names no repo and no commit for the plugin $plugin"
  [[ "$ref" =~ ^[0-9a-f]{40}$ ]] || fail "$settings pins the plugin $plugin at '$ref', which is not a full commit"

  add() { codex plugin marketplace add "$repo" --ref "$ref" 2>&1; }
  # Codex refuses a new commit for a marketplace that it has, so a home with another pin loses the marketplace first.
  # Any other fault keeps the marketplace that the home has.
  if ! out="$(add)"; then
    grep -Fq 'already added from a different source' <<<"$out" || fail "cannot add the marketplace $repo at $ref: $out"
    codex plugin marketplace remove "$marketplace" >/dev/null 2>&1
    out="$(add)" || fail "cannot add the marketplace $repo at $ref: $out"
  fi
  out="$(codex plugin add "$plugin" 2>&1)" || fail "cannot install the plugin $plugin from the marketplace: $out"
  pinned+=("$name:$ref")
done

# This command makes no model call. It prints what a new session gives the model.
input="$(codex debug prompt-input check 2>/dev/null)"
for entry in "${pinned[@]}"; do
  name="${entry%%:*}"
  grep -Eq "(^|[^[:alnum:]_-])$name:" <<<"$input" || fail "the plugin $name is installed at ${entry#*:}, and a new Codex session lists none of its skills"
  echo "codex-plugins: Codex has the $name plugin at ${entry#*:}"
done
