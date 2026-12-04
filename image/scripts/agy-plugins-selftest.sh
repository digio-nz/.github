#!/usr/bin/env bash
# agy-plugins.sh installs each plugin from a clone at the pin of the managed settings, needs no network at the pin,
# moves a home from another pin, and fails loudly.
set -euo pipefail
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
TEST_DIR="$(mktemp -d)"
trap 'rm -rf "$TEST_DIR"' EXIT

fail() {
  echo "FAIL: $*" >&2
  exit 1
}

g() { git -c user.name=t -c user.email=t@example.com "$@"; }
# A marketplace repo with the plugin kit in the folder plugins/kit, at two commits.
mkdir -p "$TEST_DIR/src/.claude-plugin" "$TEST_DIR/src/plugins/kit"
printf '{"name":"kits","plugins":[{"name":"kit","source":"./plugins/kit"}]}\n' > "$TEST_DIR/src/.claude-plugin/marketplace.json"
echo one > "$TEST_DIR/src/plugins/kit/version"
g -C "$TEST_DIR/src" init -q && g -C "$TEST_DIR/src" add -A && g -C "$TEST_DIR/src" commit -qm one
old="$(git -C "$TEST_DIR/src" rev-parse HEAD)"
echo two > "$TEST_DIR/src/plugins/kit/version"
g -C "$TEST_DIR/src" commit -qam two
pin="$(git -C "$TEST_DIR/src" rev-parse HEAD)"
git -C "$TEST_DIR/src" config uploadpack.allowAnySHA1InWant true

settings="$TEST_DIR/managed-settings.json"
pin_settings() { # <ref> [plugin]
  jq -n --arg r "$1" --arg p "${2:-kit@kits}" '{extraKnownMarketplaces: {kits: {source: {source: "github", repo: "example/kits", ref: $r}}},
    enabledPlugins: {($p): true, "off@kits": false}}' > "$settings"
}
# A stand-in agy. It copies the folder and lists each plugin it has, with SKILLS skills.
mkdir "$TEST_DIR/bin" "$TEST_DIR/agy"
cat > "$TEST_DIR/bin/agy" <<'STUB'
#!/usr/bin/env bash
case "$1 $2" in
  "plugin install") [ -d "$3" ] || { echo "Error: install target must be a directory: $3" >&2; exit 1; }
    rm -rf "$AGY/$(basename "$3")"; cp -R "$3" "$AGY/" ;;
  "plugin list") for d in "$AGY"/*/; do [ -d "$d" ] || continue
      printf '{"name":"%s","enabled":true,"skills":%s,"version":"%s"}\n' "$(basename "$d")" "${SKILLS:-[\"a\"]}" "$(cat "$d/version")"; done | jq -s . ;;
  *) echo "the stand-in agy does not know: $*" >&2; exit 2 ;;
esac
STUB
chmod +x "$TEST_DIR/bin/agy"
export AGY="$TEST_DIR/agy" XDG_CACHE_HOME="$TEST_DIR/cache"
# Git takes example/kits from the local repo, and OFFLINE sends it to a path that does not exist.
run() {
  local to="$TEST_DIR/src"; [ -z "${OFFLINE:-}" ] || to="$TEST_DIR/nowhere"
  PATH="$TEST_DIR/bin:$PATH" CLAUDE_MANAGED_SETTINGS="$settings" GIT_CONFIG_COUNT=1 \
    GIT_CONFIG_KEY_0="url.file://$to.insteadOf" GIT_CONFIG_VALUE_0="https://github.com/example/kits.git" \
    bash "$DIR/agy-plugins.sh" 2>&1
}
clones="$XDG_CACHE_HOME/digio/agent-plugins/kits"

pin_settings "$old"
out="$(run)" || fail "a home with no plugin: $out"
[ "$out" = "agy-plugins: Antigravity has the kit plugin at $old" ] || fail "a home with no plugin: the script said: $out"
[ "$(cat "$AGY/kit/version")" = one ] || fail "agy did not get the folder at the pin"
[ ! -e "$AGY/off" ] || fail "the script installed a plugin that the settings turn off"

pin_settings "$pin"
out="$(run)" || fail "a home at another pin: $out"
[ "$(cat "$AGY/kit/version")" = two ] || fail "a home at another pin kept the old folder"
[ "$(ls "$clones")" = "$pin" ] || fail "the clone of the old pin stayed: $(ls "$clones")"

out="$(OFFLINE=1 run)" || fail "a home at the pin, with no network: $out"

# A run that stopped halfway leaves a temporary clone, never a clone at the pin.
mkdir -p "$clones/.clone.left/.git"
out="$(run)" || fail "a home with a clone that a run left halfway: $out"
[ "$(ls -A "$clones")" = "$pin" ] || fail "the clone that a run left halfway stayed: $(ls -A "$clones")"

rm -rf "$clones"
if out="$(OFFLINE=1 run)"; then fail "a home with no clone and no network passed: $out"; fi
case "$out" in "FAIL: agy-plugins: cannot clone example/kits at $pin: "*) ;; *) fail "no network: the script said: $out" ;; esac
[ -z "$(ls -A "$clones")" ] || fail "a failed clone left a folder: $(ls -A "$clones")"

if out="$(SKILLS='[]' run)"; then fail "a plugin that agy lists with no skill passed: $out"; fi
[ "$out" = "FAIL: agy-plugins: the plugin kit is installed at $pin, and agy lists it with no skill or turned off" ] \
  || fail "no skill: the script said: $out"

pin_settings "$pin" other@kits
if out="$(run)"; then fail "a plugin that the marketplace does not have passed: $out"; fi
[ "$out" = "FAIL: agy-plugins: the marketplace example/kits at $pin names no folder for the plugin other" ] \
  || fail "no folder: the script said: $out"

pin_settings main
if out="$(run)"; then fail "a pin that is a branch passed: $out"; fi
case "$out" in "FAIL: agy-plugins: $settings pins the plugin kit@kits at 'main',"*) ;; *) fail "a branch pin: the script said: $out" ;; esac

echo '{}' > "$settings"
if out="$(run)"; then fail "settings with no plugin passed: $out"; fi
[ "$out" = "FAIL: agy-plugins: $settings turns on no plugin" ] || fail "no plugin in the settings: the script said: $out"

pin_settings "$pin"
if out="$(PATH="/usr/bin:/bin" CLAUDE_MANAGED_SETTINGS="$settings" bash "$DIR/agy-plugins.sh" 2>&1)"; then fail "a home with no agy passed: $out"; fi
case "$out" in "FAIL: agy-plugins: this image has no agy,"*) ;; *) fail "no agy: the script said: $out" ;; esac

echo "agy-plugins self-test passed"
