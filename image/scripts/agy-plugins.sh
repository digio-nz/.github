#!/usr/bin/env bash
# agy-plugins: install for Antigravity in this home each plugin that the managed settings of Claude Code turn on, at the
# commit that they pin. agy installs a plugin only from a folder or an unpinned URL, so the script keeps a clone of each
# marketplace at its pin and installs the folder that the marketplace names for the plugin. A run with each clone at its
# pin needs no network. Exit 1 and name the fault when agy does not list a plugin as on, with skills.
set -uo pipefail
settings="${CLAUDE_MANAGED_SETTINGS:-/etc/claude-code/managed-settings.json}"
cache="${XDG_CACHE_HOME:-$HOME/.cache}/digio/agent-plugins"
fail() { echo "FAIL: agy-plugins: $*" >&2; exit 1; }
last() { printf '%s\n' "$1" | tail -n 1; }

command -v agy >/dev/null || fail "this image has no agy, so Antigravity gets no plugin. An image from tools.tsv with the agy row has it"
plugins="$(jq -er '.enabledPlugins | to_entries[] | select(.value == true) | .key' "$settings" 2>/dev/null)" \
  || fail "$settings turns on no plugin"
for plugin in $plugins; do
  name="${plugin%@*}" marketplace="${plugin#*@}"
  source_of() { jq -er --arg m "$marketplace" ".extraKnownMarketplaces[\$m].source.$1" "$settings" 2>/dev/null; }
  { repo="$(source_of repo)" && ref="$(source_of ref)"; } || fail "$settings names no repo and no commit for the plugin $plugin"
  [[ "$ref" =~ ^[0-9a-f]{40}$ ]] || fail "$settings pins the plugin $plugin at '$ref', which is not a full commit"

  # A clone appears at its pin only when it is complete, so a run that stops halfway leaves no clone to trust.
  clone="$cache/$marketplace/$ref"
  if [ ! -d "$clone" ]; then
    mkdir -p "$cache/$marketplace" && tmp="$(mktemp -d "$cache/$marketplace/.clone.XXXXXX")" || fail "cannot write $cache"
    out="$(git init -q "$tmp" 2>&1 && git -C "$tmp" fetch -q --depth 1 "https://github.com/$repo.git" "$ref" 2>&1 \
      && git -C "$tmp" checkout -q FETCH_HEAD 2>&1)" || { rm -rf "$tmp"; fail "cannot clone $repo at $ref: $(last "$out")"; }
    mv "$tmp" "$clone" || fail "cannot move the clone of $repo into $clone"
  fi
  find "$cache/$marketplace" -mindepth 1 -maxdepth 1 ! -name "$ref" -exec rm -rf {} +
  path="$(jq -er --arg n "$name" '.plugins[] | select(.name == $n) | .source | strings' "$clone/.claude-plugin/marketplace.json" 2>/dev/null)" \
    || fail "the marketplace $repo at $ref names no folder for the plugin $name"
  out="$(agy plugin install "$clone/$path" 2>&1)" || fail "cannot install the plugin $name from $repo at $ref: $(last "$out")"
  agy plugin list --json 2>/dev/null | jq -e --arg n "$name" 'any(.[]; .name == $n and .enabled and (.skills | length > 0))' >/dev/null \
    || fail "the plugin $name is installed at $ref, and agy lists it with no skill or turned off"
  echo "agy-plugins: Antigravity has the $name plugin at $ref"
done
