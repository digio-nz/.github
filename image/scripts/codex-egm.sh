#!/usr/bin/env bash
# codex-egm: install the Elephant Goldfish Model plugin for Codex in this home, at the commit that the managed settings
# of Claude Code pin. Codex has no setting that installs a plugin, so each start runs this script. A run with the plugin
# already at the pin needs no network. Exit 1 and name the fault when a new Codex session does not list the plugin's skills.
set -uo pipefail
settings="${CLAUDE_MANAGED_SETTINGS:-/etc/claude-code/managed-settings.json}"
fail() { echo "FAIL: codex-egm: $*" >&2; exit 1; }

source_of() { jq -er ".extraKnownMarketplaces.egm.source.$1" "$settings" 2>/dev/null; }
{ repo="$(source_of repo)" && ref="$(source_of ref)"; } || fail "$settings names no repo and no commit for the egm plugin"
[[ "$ref" =~ ^[0-9a-f]{40}$ ]] || fail "$settings pins the egm plugin at '$ref', which is not a full commit"

add() { codex plugin marketplace add "$repo" --ref "$ref" 2>&1; }
# Codex refuses a new commit for a marketplace that it has, so a home with another pin loses the marketplace first.
if ! out="$(add)"; then
  codex plugin marketplace remove egm >/dev/null 2>&1
  out="$(add)" || fail "cannot add the marketplace $repo at $ref: $out"
fi
out="$(codex plugin add egm@egm 2>&1)" || fail "cannot install the plugin from the marketplace: $out"
# This command makes no model call. It prints what a new session gives the model.
input="$(codex debug prompt-input check 2>/dev/null)"
grep -Fq 'egm:egm-review' <<<"$input" || fail "the plugin is installed at $ref, and a new Codex session does not list the skill egm:egm-review"
echo "codex-egm: Codex has the egm plugin at $ref"
