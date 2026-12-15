#!/usr/bin/env bash
# claude-plugins.sh installs each plugin in a home with none, moves a copy from another commit to the pin, needs no
# network at the pins, and names each plugin that is not at its pin.
set -euo pipefail
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
TEST_DIR="$(mktemp -d)"
trap 'rm -rf "$TEST_DIR"' EXIT

fail() {
  echo "FAIL: $*" >&2
  exit 1
}

pin=0123456789abcdef0123456789abcdef01234567
other=fedcba9876543210fedcba9876543210fedcba98
settings="$TEST_DIR/managed-settings.json"
pin_settings() { # <pin of egm> <pin of kit>
  jq -n --arg a "$1" --arg b "$2" '{
    extraKnownMarketplaces: {
      egm: {source: {source: "github", repo: "example/egm", ref: $a}},
      kits: {source: {source: "github", repo: "example/kits", ref: $b}}},
    enabledPlugins: {"egm@egm": true, "kit@kits": true, "off@kits": false}}' > "$settings"
}
# A stand-in Claude Code. $MARKETS/<marketplace> holds the commit of its clone in the home. A session start moves each
# clone to its pin and installs a plugin whose clone was at the pin before, as Claude Code does. An update moves a copy to
# the commit of its clone, unless SAME_VERSION gives both commits one version. OFFLINE stops each fetch.
mkdir "$TEST_DIR/bin" "$TEST_DIR/markets" "$TEST_DIR/home"
cat > "$TEST_DIR/bin/claude" <<'STUB'
#!/usr/bin/env bash
echo "claude $*" >> "$CALLS"
db="$HOME/.claude/plugins/installed_plugins.json"
[ -e "$db" ] || { mkdir -p "${db%/*}" && echo '{"version":2,"plugins":{}}' > "$db"; }
version() { [ -n "${SAME_VERSION:-}" ] && echo 1.0.0 || echo "1.0.${1:0:4}"; }
record() { jq --arg p "$1" --arg c "$2" --arg v "$(version "$2")" '.plugins[$p] = [{scope: "managed", version: $v, gitCommitSha: $c}]' "$db" > "$db.new" && mv "$db.new" "$db"; }
commit() { jq -r --arg p "$1" '.plugins[$p][0].gitCommitSha // empty' "$db"; }
pin() { jq -r --arg m "$1" '.extraKnownMarketplaces[$m].source.ref' "$CLAUDE_MANAGED_SETTINGS"; }
case "$*" in
  "-p /reload-plugins --no-session-persistence --setting-sources  --strict-mcp-config")
    [ "$CLAUDE_CODE_SYNC_PLUGIN_INSTALL" = 1 ] && [ "$PWD" = / ] || { echo "the session start runs in the background" >&2; exit 2; }
    [ -z "${START_FAILS:-}" ] || { echo "Error: no session"; exit 1; }
    if [ -z "${OFFLINE:-}" ]; then
      for p in $(jq -r '.enabledPlugins | to_entries[] | select(.value) | .key' "$CLAUDE_MANAGED_SETTINGS"); do
        m="${p#*@}" ref="$(pin "${p#*@}")"
        [ "$(cat "$MARKETS/$m" 2>/dev/null)" != "$ref" ] || [ -n "$(commit "$p")" ] || record "$p" "$ref"
        echo "$ref" > "$MARKETS/$m"
      done
    fi
    echo "Reloaded: 2 plugins" ;;
  "plugin update "*" --scope managed --json")
    p="$3" m="${3#*@}"; ref="$(cat "$MARKETS/$m" 2>/dev/null)"
    out() { jq -nc --arg o "$1" --arg u "$2" --arg m "$3" --arg v "$4" '{command: "update", outcome: $o, updateOutcome: $u, message: $m, newVersion: $v}'; }
    [ -n "$ref" ] && [ "$ref" = "$(pin "$m")" ] || { out failed "" "Plugin \"${p%@*}\" not found" ""; exit 1; }
    has="$(commit "$p")"; [ -n "$has" ] || { out failed "" "Plugin \"${p%@*}\" is not installed" ""; exit 1; }
    if [ "$(version "$has")" = "$(version "$ref")" ]; then out ok up_to_date "already at the latest version" "$(version "$ref")"; exit 0; fi
    record "$p" "$ref"; out ok updated "updated" "$(version "$ref")" ;;
  *) echo "the stand-in Claude Code does not know: $*" >&2; exit 2 ;;
esac
STUB
chmod +x "$TEST_DIR/bin/claude"
export CALLS="$TEST_DIR/calls" MARKETS="$TEST_DIR/markets"
db="$TEST_DIR/home/.claude/plugins/installed_plugins.json"
run() { : > "$CALLS"; HOME="$TEST_DIR/home" PATH="$TEST_DIR/bin:$PATH" CLAUDE_MANAGED_SETTINGS="$settings" bash "$DIR/claude-plugins.sh" 2>&1; }
commit() { jq -r --arg p "$1" '.plugins[$p][0].gitCommitSha' "$db"; }
fresh_home() { rm -rf "$TEST_DIR/home/.claude" "${MARKETS:?}"/*; }
at_pins="claude-plugins: Claude Code has the egm plugin at $pin
claude-plugins: Claude Code has the kit plugin at $other"

pin_settings "$pin" "$other"
out="$(run)" || fail "a home with no plugin: $out"
[ "$out" = "$at_pins" ] || fail "a home with no plugin: the script said: $out"
[ "$(grep -c '^claude -p /reload-plugins' "$CALLS")" = 2 ] || fail "a home with no plugin did not get two session starts: $(cat "$CALLS")"
! grep -Fq 'off@kits' "$CALLS" || fail "the script touched a plugin that the settings turn off"

out="$(OFFLINE=1 run)" || fail "a home at the pins, with no network: $out"
[ "$out" = "$at_pins" ] || fail "a home at the pins: the script said: $out"
[ ! -s "$CALLS" ] || fail "a home at the pins ran Claude Code: $(cat "$CALLS")"

pin_settings "$other" "$other"
out="$(run)" || fail "a pin that moved: $out"
[ "$(commit egm@egm)" = "$other" ] || fail "a pin that moved kept the copy at $(commit egm@egm)"
grep -Fxq 'claude plugin update egm@egm --scope managed --json' "$CALLS" || fail "a pin that moved ran no update: $(cat "$CALLS")"
! grep -Fq 'update kit@kits' "$CALLS" || fail "the script updated a plugin at its pin: $(cat "$CALLS")"

pin_settings "$pin" "$other"
if out="$(SAME_VERSION=1 run)"; then fail "a pin that moved with no new version passed: $out"; fi
[ "$out" = "FAIL: claude-plugins: the plugin egm@egm is at $other, not at its pin $pin. Both commits have the version 1.0.0, and claude plugin update keeps a copy of the same version
claude-plugins: Claude Code has the kit plugin at $other" ] || fail "no new version: the script said: $out"

echo "$other" > "$MARKETS/egm"
if out="$(OFFLINE=1 run)"; then fail "a pin that moved, with no network, passed: $out"; fi
case "$out" in "FAIL: claude-plugins: the plugin egm@egm is at $other, not at its pin $pin: Plugin \"egm\" not found"*) ;; *) fail "no network: the script said: $out" ;; esac

fresh_home
if out="$(OFFLINE=1 run)"; then fail "a home with no plugin and no network passed: $out"; fi
[ "$out" = "FAIL: claude-plugins: the plugin egm@egm is not installed in this home, and its pin is $pin
FAIL: claude-plugins: the plugin kit@kits is not installed in this home, and its pin is $other" ] \
  || fail "no plugin and no network: the script said: $out"

if out="$(START_FAILS=1 run)"; then fail "a failed session start passed: $out"; fi
case "$out" in "FAIL: claude-plugins: a session start of Claude Code failed: Error: no session
FAIL: claude-plugins: the plugin egm@egm is not installed"*) ;; *) fail "a failed session start: the script said: $out" ;; esac

mkdir -p "${db%/*}" && echo 'not json' > "$db"
if out="$(run)"; then fail "an unreadable list of installed plugins passed: $out"; fi
[ "$out" = "FAIL: claude-plugins: cannot read the installed plugins from $db" ] || fail "an unreadable list: the script said: $out"
[ ! -s "$CALLS" ] || fail "an unreadable list reached Claude Code: $(cat "$CALLS")"
fresh_home

pin_settings main "$other"
if out="$(run)"; then fail "a pin that is a branch passed: $out"; fi
case "$out" in "FAIL: claude-plugins: $settings pins the plugin egm@egm at 'main',"*) ;; *) fail "a branch pin: the script said: $out" ;; esac
[ ! -s "$CALLS" ] || fail "a branch pin reached Claude Code: $(cat "$CALLS")"

pin_settings "$pin" "$other"; jq '.enabledPlugins["new@nowhere"] = true' "$settings" > "$settings.new" && mv "$settings.new" "$settings"
if out="$(run)"; then fail "a plugin with no marketplace passed: $out"; fi
[ "$out" = "FAIL: claude-plugins: $settings names no commit for the plugin new@nowhere" ] || fail "no marketplace: the script said: $out"

echo '{}' > "$settings"
if out="$(run)"; then fail "settings with no plugin passed: $out"; fi
[ "$out" = "FAIL: claude-plugins: $settings turns on no plugin" ] || fail "no plugin in the settings: the script said: $out"

echo "claude-plugins self-test passed"
