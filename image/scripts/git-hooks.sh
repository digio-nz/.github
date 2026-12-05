#!/usr/bin/env bash
# post-create.sh and post-start.sh run this: every git push in the container must run secret-guard.
# The image bakes the hooks and names their shims in the system gitconfig. A global core.hooksPath overrides the system
# one, and git runs no hook when the path is missing, so this exits 1 and names the fault when no pre-push hook is in effect.
set -euo pipefail

guarded() { [ -n "$1" ] && [ -x "$1/pre-push" ]; }

system="$(git config --system --type=path --get core.hooksPath || true)"
global="$(git config --global --type=path --get core.hooksPath || true)"
path="${global:-$system}"
guarded "$path" || { echo "hooks: core.hooksPath is '${path:-unset}' and has no pre-push hook; git push is not guarded" >&2; exit 1; }
