#!/usr/bin/env bash
# workbench-start.sh [command...]: the image's CMD, for a container that no dev container tool starts, such as the one on msi.
# Codespaces, VS Code and the devcontainer CLI replace CMD and run post-create.sh and post-start.sh from their own slots.
# This runs them from a digio-nz/.github checkout at ~/.digio/github, which each start pulls, on the same lifecycle in the
# background: post-create.sh until it succeeds once in this home, then post-start.sh at each start.
# Then it execs T3, or the command given.
# The last line of its log, "start: exit N", is the start-up result.
set -u
# The same as .devcontainer/devcontainer.json containerEnv; T3 and the agents it starts inherit it.
export WORKBENCH=1 BASH_ENV="$HOME/.digio/node-auth-token.sh"
# The token of the workbench's 1Password service account. T3 and each agent that it starts inherit it, so `op read` needs no sign-in.
token_file="$HOME/.config/digio/op-workbench"
if [ -r "$token_file" ]; then OP_SERVICE_ACCOUNT_TOKEN="$(tr -d '[:space:]' < "$token_file")"; export OP_SERVICE_ACCOUNT_TOKEN; fi
scripts="$HOME/.digio/github"
state="$HOME/.local/state/digio-workbench"
mkdir -p "$state"
# A caller can start a program in this container at any moment, so the machine id of the home goes in first.
# post-start.sh reports the line in machine-id.fail.
if command -v machine-id.sh >/dev/null; then machine-id.sh 2>"$state/machine-id.fail" || true; fi
# With a service account, this script runs itself once more inside `op run`. The start scripts, T3 and each agent then have each
# value of the reference file in their environment, and no value goes to a file. `op run` hides a value that a process prints.
# A test with a time limit comes first, and it runs up to 3 times, because at boot the network can come up after this script.
# This script waits for that run, because it can fail after its test passed. The inner script leaves op-env.loaded, so a run with
# no such file never started the command, and it counts as a failed attempt.
# When 1Password does not answer, the start goes on with no values, and post-start.sh reports the line in op-env.fail.
refs="${WORKBENCH_OP_ENV:-/opt/digio/workbench-op.env}"
if [ -n "${WORKBENCH_OP_ENV_LOADED:-}" ]; then
  : > "$state/op-env.loaded"
else
  rm -f "$state/op-env.fail"
  if [ -n "${OP_SERVICE_ACCOUNT_TOKEN:-}" ] && [ -r "$refs" ]; then
    attempts=3
    for attempt in $(seq "$attempts"); do
      if timeout 45 op run --env-file "$refs" -- true 2>"$state/op-run.err"; then
        rm -f "$state/op-env.loaded"
        stopped="" op_pid=""
        # The container stops with a signal to this script, and T3 must get it. A shell starts a background command with INT and
        # QUIT ignored and with no input, so the subshell puts both back.
        for signal in TERM INT HUP; do
          # shellcheck disable=SC2064 # the signal name expands now
          trap "stopped=1; [ -z \"\$op_pid\" ] || kill -$signal \"\$op_pid\" 2>/dev/null" "$signal"
        done
        (trap - TERM INT HUP QUIT; WORKBENCH_OP_ENV_LOADED=1 exec op run --env-file "$refs" -- "$0" "$@") <&0 &
        op_pid=$!
        while :; do
          wait "$op_pid"; code=$?
          kill -0 "$op_pid" 2>/dev/null || break
        done
        trap - TERM INT HUP
        if [ -n "$stopped" ] || [ -e "$state/op-env.loaded" ]; then exit "$code"; fi
        echo "op run passed its test, then exited $code before it started the command" > "$state/op-run.err"
      fi
      [ "$attempt" -eq "$attempts" ] || sleep "${WORKBENCH_OP_RETRY_PAUSE:-10}"
    done
    echo "FAIL: workbench: op did not read each reference of $refs in $attempts attempts of 45 seconds each, so T3 and the start scripts have no credential: $(tr '\n' ' ' < "$state/op-run.err")" > "$state/op-env.fail"
  fi
fi
{
  if [ -d "$scripts/.git" ]; then
    git -C "$scripts" pull -q --ff-only || echo "digio-nz/.github refresh failed; using the existing checkout" >&2
  else
    git clone -q https://github.com/digio-nz/.github.git "$scripts" || echo "digio-nz/.github clone failed" >&2
  fi
  { [ -e "$state/created" ] || { bash "$scripts/image/scripts/post-create.sh" && touch "$state/created"; }; } \
    && bash "$scripts/image/scripts/post-start.sh"
  echo "start: exit $?"
} > "$state/start.log" 2>&1 &
# T3 starts in /workspaces, and with no flag it makes a project of that folder at each start.
[ "$#" -gt 0 ] || set -- t3 --no-browser --host 0.0.0.0 --port 3773 --auto-bootstrap-project-from-cwd=false
exec "$@"
