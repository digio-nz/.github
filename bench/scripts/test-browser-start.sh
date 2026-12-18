#!/usr/bin/env bash
# Starts test-browser: a display, a viewer for a person and a Playwright MCP server for an agent.
set -euo pipefail

display="${TEST_BROWSER_DISPLAY:-:1}"
geometry="${TEST_BROWSER_GEOMETRY:-1440x900}"
view_port="${TEST_BROWSER_VIEW_PORT:-6080}"
mcp_port="${TEST_BROWSER_MCP_PORT:-8931}"
data="${TEST_BROWSER_DATA:-$HOME/data}"
novnc="${TEST_BROWSER_NOVNC_DIR:-/usr/share/novnc}"
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
bypass_page="$here/test-browser-bypass.ts"

fail() {
  echo "test-browser-start: $*" >&2
  exit 1
}

for tool in Xvnc openbox websockify playwright-mcp; do
  command -v "$tool" >/dev/null || fail "missing tool: $tool"
done
[ -f "$novnc/vnc.html" ] || fail "missing viewer page: $novnc/vnc.html"

# Each bypass rule is <host pattern>=<secret>. A secret goes only to the hosts of its rule. A pattern that starts with a wildcard label names the sites of other people.
# A message names the host of a rule and never its secret.
bypass_rules="${TEST_BROWSER_BYPASS:-}"
rule_count=0
IFS=', ' read -ra rule_list <<<"$bypass_rules"
for rule in "${rule_list[@]}"; do
  [ -n "$rule" ] || continue
  rule_count=$((rule_count + 1))
  [[ "$rule" == *=* ]] || fail "TEST_BROWSER_BYPASS: rule $rule_count has no '='; a rule is <host pattern>=<secret>"
  host="${rule%%=*}"
  # A first part with no dot can be a secret in the wrong place, so the message does not print it.
  [[ "$host" == *.* ]] || fail "TEST_BROWSER_BYPASS: rule $rule_count does not start with a host name; a rule is <host pattern>=<secret>"
  [[ "$host" =~ ^[a-z0-9]([a-z0-9*-]*[a-z0-9*])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$ ]] \
    || fail "TEST_BROWSER_BYPASS: '$host' is not a host name; a wildcard goes inside the first label only, after a name"
  [ -n "${rule#*=}" ] || fail "TEST_BROWSER_BYPASS: the rule of $host has no secret"
done

mkdir -p "$data/profile" "$data/output"
vnc_port=$((5900 + ${display#:}))
declare -A names

# A stop with no clean exit, such as a reboot of the host, leaves the lock and the socket in the container, and Xvnc then refuses the display.
rm -f "/tmp/.X${display#:}-lock" "/tmp/.X11-unix/X${display#:}"

# The viewer has no password. Only the tailnet serve and the network of the bench reach these ports.
Xvnc "$display" -geometry "$geometry" -depth 24 -SecurityTypes None -localhost -AlwaysShared &
names[$!]="Xvnc"
for _ in $(seq 50); do
  [ -S "/tmp/.X11-unix/X${display#:}" ] && break
  sleep 0.1
done
[ -S "/tmp/.X11-unix/X${display#:}" ] || fail "display $display did not start"

DISPLAY="$display" openbox &
names[$!]="openbox"

websockify --web "$novnc" "0.0.0.0:$view_port" "127.0.0.1:$vnc_port" &
names[$!]="websockify"

mcp_args=(
  --browser chromium
  --host 0.0.0.0
  --port "$mcp_port"
  --user-data-dir "$data/profile"
  --output-dir "$data/output"
  # The client's roots are folders of test-agent, which this container does not have.
  --ignore-roots
  --save-session
  # The video tools: each run of the test agent records its video, the evidence of each result.
  --caps devtools
  --viewport-size "${geometry/x/,}"
  --shared-browser-context
)
[ -n "${TEST_BROWSER_MCP_ALLOWED_HOSTS:-}" ] && mcp_args+=(--allowed-hosts "$TEST_BROWSER_MCP_ALLOWED_HOSTS")
[ -n "${TEST_BROWSER_ALLOWED_ORIGINS:-}" ] && mcp_args+=(--allowed-origins "$TEST_BROWSER_ALLOWED_ORIGINS")
[ -n "${TEST_BROWSER_SECRETS_FILE:-}" ] && mcp_args+=(--secrets "$TEST_BROWSER_SECRETS_FILE")
[ "${TEST_BROWSER_NO_SANDBOX:-}" = 1 ] && mcp_args+=(--no-sandbox)

if [ "$rule_count" -gt 0 ]; then
  [ -f "$bypass_page" ] || fail "missing init page: $bypass_page"
  mcp_args+=(--init-page "$bypass_page")
fi

# With no roots, the working folder is the workspace root, so a file with a name goes to the output folder too.
mkdir -p "$data/output"
(cd "$data/output" && DISPLAY="$display" exec playwright-mcp "${mcp_args[@]}") &
names[$!]="playwright-mcp"

echo "test-browser-start: viewer on port $view_port (/vnc.html?autoconnect=1&resize=scale), MCP on port $mcp_port (/mcp)"

trap 'kill "${!names[@]}" 2>/dev/null || true' EXIT
dead=0
wait -n -p dead "${!names[@]}" || true
fail "${names[$dead]:-a process} stopped; test-browser stops with it"
