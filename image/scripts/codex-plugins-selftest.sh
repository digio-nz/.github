#!/usr/bin/env bash
# codex-plugins.sh installs each plugin at the pin of the managed settings, moves a home from another pin, and fails loudly.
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
# A stand-in Codex. $HOMES/<marketplace> holds the commit of that marketplace in the home, LISTS the skills that a session lists.
mkdir "$TEST_DIR/bin" "$TEST_DIR/homes"
cat > "$TEST_DIR/bin/codex" <<'STUB'
#!/usr/bin/env bash
echo "codex $*" >> "$CALLS"
case "$*" in
  "plugin marketplace add example/"*" --ref "*)
    mp="${4#example/}"; has="$(cat "$HOMES/$mp" 2>/dev/null)"
    [ -z "${OFFLINE:-}" ] || [ "$has" = "$6" ] || { echo "Error: cannot reach the source" >&2; exit 1; }
    [ -z "$has" ] || [ "$has" = "$6" ] || { echo "Error: marketplace '$mp' is already added from a different source" >&2; exit 1; }
    echo "$6" > "$HOMES/$mp" ;;
  "plugin marketplace remove "*) [ -f "$HOMES/$4" ] || exit 1; rm "$HOMES/$4" ;;
  "plugin add "*) [ -f "$HOMES/${3#*@}" ] || { echo "Error: no marketplace ${3#*@}" >&2; exit 1; } ;;
  "debug prompt-input check") for s in ${LISTS:-egm:egm-review kit:tdd}; do echo "{\"text\":\"- $s: a skill\"}"; done ;;
  *) echo "the stand-in Codex does not know: $*" >&2; exit 2 ;;
esac
STUB
chmod +x "$TEST_DIR/bin/codex"
export CALLS="$TEST_DIR/calls" HOMES="$TEST_DIR/homes"
run() { : > "$CALLS"; PATH="$TEST_DIR/bin:$PATH" CLAUDE_MANAGED_SETTINGS="$settings" bash "$DIR/codex-plugins.sh" 2>&1; }

pin_settings "$pin" "$other"
out="$(run)" || fail "a home with no plugin: $out"
[ "$out" = "codex-plugins: Codex has the egm plugin at $pin
codex-plugins: Codex has the kit plugin at $other" ] || fail "a home with no plugin: the script said: $out"
{ [ "$(cat "$HOMES/egm")" = "$pin" ] && [ "$(cat "$HOMES/kits")" = "$other" ]; } || fail "a home with no plugin did not get each pin"
! grep -Fq 'off@kits' "$CALLS" || fail "the script installed a plugin that the settings turn off"

out="$(OFFLINE=1 run)" || fail "a home at the pins, with no network: $out"
! grep -Fq 'marketplace remove' "$CALLS" || fail "a home at the pins lost a marketplace: $(cat "$CALLS")"

echo "$other" > "$HOMES/egm"
out="$(run)" || fail "a home at another pin: $out"
[ "$(cat "$HOMES/egm")" = "$pin" ] || fail "a home at another pin kept its commit"
grep -Fxq 'codex plugin marketplace remove egm' "$CALLS" || fail "a home at another pin kept its marketplace: $(cat "$CALLS")"

echo "$other" > "$HOMES/egm"
if out="$(OFFLINE=1 run)"; then fail "a move to another pin with no network passed: $out"; fi
[ "$(cat "$HOMES/egm")" = "$other" ] || fail "a fault other than a source conflict removed the marketplace that the home had"
! grep -Fq 'marketplace remove' "$CALLS" || fail "a fault other than a source conflict ran a remove: $(cat "$CALLS")"
echo "$pin" > "$HOMES/egm"

rm "$HOMES/kits"
if out="$(OFFLINE=1 run)"; then fail "a home with no kit marketplace and no network passed: $out"; fi
case "$out" in "FAIL: codex-plugins: cannot add the marketplace example/kits at $other: "*) ;; *) fail "no network: the script said: $out" ;; esac

if out="$(LISTS=egm:egm-review run)"; then fail "a session that lists no skill of kit passed: $out"; fi
[ "$out" = "codex-plugins: Codex has the egm plugin at $pin
FAIL: codex-plugins: the plugin kit is installed at $other, and a new Codex session lists none of its skills" ] \
  || fail "no skill of kit: the script said: $out"

pin_settings main "$other"
if out="$(run)"; then fail "a pin that is a branch passed: $out"; fi
case "$out" in "FAIL: codex-plugins: $settings pins the plugin egm@egm at 'main',"*) ;; *) fail "a branch pin: the script said: $out" ;; esac
[ ! -s "$CALLS" ] || fail "a branch pin reached Codex: $(cat "$CALLS")"

pin_settings "$pin" "$other"; jq '.enabledPlugins["new@nowhere"] = true' "$settings" > "$settings.new" && mv "$settings.new" "$settings"
if out="$(run)"; then fail "a plugin with no marketplace passed: $out"; fi
case "$out" in "FAIL: codex-plugins: $settings names no repo and no commit for the plugin new@nowhere") ;; *) fail "no marketplace: the script said: $out" ;; esac

echo '{}' > "$settings"
if out="$(run)"; then fail "settings with no plugin passed: $out"; fi
case "$out" in "FAIL: codex-plugins: $settings turns on no plugin") ;; *) fail "no plugin in the settings: the script said: $out" ;; esac

echo "codex-plugins self-test passed"
