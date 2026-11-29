#!/usr/bin/env bash
# codex-egm.sh installs the plugin at the pin of the managed settings, moves a home from another pin, and fails loudly.
set -euo pipefail
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
TEST_DIR="$(mktemp -d)"
trap 'rm -rf "$TEST_DIR"' EXIT

fail() {
  echo "FAIL: $*" >&2
  exit 1
}

pin=0123456789abcdef0123456789abcdef01234567
settings="$TEST_DIR/managed-settings.json"
pin_settings() { printf '{"extraKnownMarketplaces":{"egm":{"source":{"source":"github","repo":"example/egm","ref":"%s"}}}}\n' "$1" > "$settings"; }
# A stand-in Codex. HAS is the commit of the marketplace in the home, LISTS is the skill that a session lists.
mkdir "$TEST_DIR/bin"
cat > "$TEST_DIR/bin/codex" <<'STUB'
#!/usr/bin/env bash
echo "codex $*" >> "$CALLS"
has="$(cat "$HAS" 2>/dev/null)"
case "$*" in
  "plugin marketplace add example/egm --ref "*)
    [ -z "${OFFLINE:-}" ] || [ "$has" = "$6" ] || { echo "Error: cannot reach the source" >&2; exit 1; }
    [ -z "$has" ] || [ "$has" = "$6" ] || { echo "Error: marketplace 'egm' is already added from a different source" >&2; exit 1; }
    echo "$6" > "$HAS" ;;
  "plugin marketplace remove egm") [ -n "$has" ] || exit 1; rm "$HAS" ;;
  "plugin add egm@egm") [ -n "$has" ] || { echo "Error: no marketplace egm" >&2; exit 1; } ;;
  "debug prompt-input check") [ -z "$has" ] || echo "{\"text\":\"- ${LISTS:-egm:egm-review}: review a design\"}" ;;
  *) echo "the stand-in Codex does not know: $*" >&2; exit 2 ;;
esac
STUB
chmod +x "$TEST_DIR/bin/codex"
export CALLS="$TEST_DIR/calls" HAS="$TEST_DIR/has"
run() { : > "$CALLS"; PATH="$TEST_DIR/bin:$PATH" CLAUDE_MANAGED_SETTINGS="$settings" bash "$DIR/codex-egm.sh" 2>&1; }

pin_settings "$pin"
out="$(run)" || fail "a home with no plugin: $out"
{ [ "$out" = "codex-egm: Codex has the egm plugin at $pin" ] && [ "$(cat "$HAS")" = "$pin" ]; } || fail "a home with no plugin: the script said: $out"

out="$(OFFLINE=1 run)" || fail "a home at the pin, with no network: $out"
! grep -Fq 'marketplace remove' "$CALLS" || fail "a home at the pin lost its marketplace: $(cat "$CALLS")"

echo "${pin//0/f}" > "$HAS"
out="$(run)" || fail "a home at another pin: $out"
[ "$(cat "$HAS")" = "$pin" ] || fail "a home at another pin kept its commit"

rm "$HAS"
if out="$(OFFLINE=1 run)"; then fail "a home with no plugin and no network passed: $out"; fi
case "$out" in "FAIL: codex-egm: cannot add the marketplace example/egm at $pin: "*) ;; *) fail "no network: the script said: $out" ;; esac

if out="$(LISTS=other:skill run)"; then fail "a session that lists no EGM skill passed: $out"; fi
case "$out" in "FAIL: codex-egm: the plugin is installed at $pin, and a new Codex session does not list"*) ;; *) fail "no EGM skill: the script said: $out" ;; esac

pin_settings main
if out="$(run)"; then fail "a pin that is a branch passed: $out"; fi
case "$out" in "FAIL: codex-egm: $settings pins the egm plugin at 'main',"*) ;; *) fail "a branch pin: the script said: $out" ;; esac
[ ! -s "$CALLS" ] || fail "a branch pin reached Codex: $(cat "$CALLS")"

echo '{}' > "$settings"
if out="$(run)"; then fail "settings with no plugin passed: $out"; fi
case "$out" in "FAIL: codex-egm: $settings names no repo and no commit"*) ;; *) fail "no plugin in the settings: the script said: $out" ;; esac

echo "codex-egm self-test passed"
