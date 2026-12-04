#!/usr/bin/env bash
# Runs at every container start: join the tailnet, set up nix, check the git hooks, and refresh Michelin, skills and briefs.
# A failed hooks check or required Michelin step is reported on stderr, and the script exits 1 after running every step.
# A tailnet failure is reported but does not fail the start.
set -uo pipefail
failed=0

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
if ! bash "$SCRIPT_DIR/tailnet-start.sh"; then
  # A tailnet failure must be visible, but it must not prevent the dev container from starting.
  echo "tailnet: setup failed; container startup will continue" >&2
fi

# A volume at /nix can be empty or can hold an older nix, and a dev container tool can give the user another uid than the owner of /nix.
if command -v nix-setup.sh >/dev/null; then
  nix-setup.sh || failed=1
else
  echo "nix: this image has no nix-setup.sh, so it has no nix"
fi

# A rebuild keeps only /workspaces, so ~/devs links to /workspaces/devs: repos keep the machines' ~/devs paths and survive it.
# Codespaces clones the codespace's own repo to /workspaces/<repo>, so devs links to it too.
link_devs() {
  local devs="$HOME/devs" root="${DIGIO_WORKSPACES:-/workspaces}" target entry own="${CODESPACE_VSCODE_FOLDER:-}"
  [ -d "$root" ] || return 0
  target="$root/devs"
  mkdir -p "$target" || return 1
  if [ -L "$devs" ]; then
    case "$(readlink "$devs")" in
      "$target") ;;
      "$root") rm "$devs" || return 1 ;;
      *) echo "devs: $devs links to $(readlink "$devs"), not $target; fix it by hand" >&2; return 1 ;;
    esac
  fi
  if [ -d "$devs" ] && [ ! -L "$devs" ]; then
    for entry in "$devs"/* "$devs"/.[!.]*; do
      [ -e "$entry" ] || continue
      [ ! -e "$target/${entry##*/}" ] || { echo "devs: $target/${entry##*/} exists; move $entry by hand" >&2; return 1; }
    done
    for entry in "$devs"/* "$devs"/.[!.]*; do [ -e "$entry" ] && { mv "$entry" "$target/" || return 1; }; done
    rmdir "$devs" || return 1
  fi
  [ -L "$devs" ] || { ln -s "$target" "$devs" && echo "devs: $devs links to $target"; } || return 1
  if [ -n "$own" ] && [ -d "$own" ] && [ "$(dirname "$own")" = "$root" ] && [ ! -e "$target/${own##*/}" ]; then
    ln -s "$own" "$target/${own##*/}" && echo "devs: $target/${own##*/} links to $own"
  fi
}
link_devs || { echo "devs: ~/devs is not linked to the kept workspace disk" >&2; failed=1; }

# A rebuild clears ~/.ssh, so a Codespace reaches GitHub over HTTPS with its own token, also for git@github.com: URLs.
if [ -n "${CODESPACES:-}" ]; then
  git config --global url."https://github.com/".insteadOf "git@github.com:" \
    || { echo "git: cannot route git@github.com: URLs over HTTPS" >&2; failed=1; }
fi

# A Codespace keeps the HumanLayer and Codex logins on the kept disk, so a rebuild keeps them. Sign out to cut access.
# A rebuild's fresh folder moves aside when the kept one already holds state.
keep_logins() {
  local root="${DIGIO_WORKSPACES:-/workspaces}" store pair path name src dst entry
  [ -n "${CODESPACES:-}" ] && [ -d "$root" ] || return 0
  store="$root/.home"
  mkdir -p "$store" && chmod 700 "$store" || return 1
  for pair in .humanlayer/riptide:humanlayer-riptide .codex:codex; do
    path="${pair%%:*}" name="${pair##*:}" src="$HOME/${pair%%:*}" dst="$store/${pair##*:}"
    [ "$(readlink "$src" 2>/dev/null)" = "$dst" ] && continue
    [ -L "$src" ] && { echo "logins: $src links to $(readlink "$src"), not $dst; fix it by hand" >&2; return 1; }
    mkdir -p "$dst" && chmod 700 "$dst" || return 1
    if [ -d "$src" ]; then
      if [ -n "$(ls -A "$dst")" ]; then
        mv "$src" "$store/replaced-$name-$(date +%Y%m%dT%H%M%S)" || return 1
      else
        for entry in "$src"/* "$src"/.[!.]*; do [ -e "$entry" ] && { mv "$entry" "$dst/" || return 1; }; done
        rmdir "$src" || return 1
      fi
    fi
    if ! mkdir -p "$(dirname "$src")" || ! ln -s "$dst" "$src"; then return 1; fi
    echo "logins: ~/$path links to $dst"
  done
}
keep_logins || { echo "logins: the HumanLayer and Codex logins are not on the kept disk" >&2; failed=1; }

# Agents commit as Digby with his hidden address, because GitHub refuses a push that exposes his private one.
set_identity() { [ -n "$(git config --global "$1")" ] || git config --global "$1" "$2"; }
if ! { set_identity user.name digbycampbell && set_identity user.email 96467498+digbycampbell@users.noreply.github.com; }; then
  echo "git: cannot set the global identity" >&2; failed=1
fi
# A worktree keeps its links as relative paths. The host sees the repositories at another path than this container,
# and an absolute link works in one of the two places only.
git config --global worktree.useRelativePaths true || { echo "FAIL: git: cannot set worktree.useRelativePaths" >&2; failed=1; }

bash "$SCRIPT_DIR/git-hooks.sh" || failed=1

SKILLS_DIR="$HOME/.digio/michelin"
# The installed skills: setup owns this clone. ~/devs/digio-skills is a working clone, and a branch there must change no agent.
SKILL_REPO="${DIGIO_SKILLS_ROOT:-$HOME/.digio/skills}"
export DIGIO_MICHELIN_ROOT="$SKILLS_DIR" DIGIO_SKILLS_ROOT="$SKILL_REPO"
content_checkout_ready() {
  local name="$1" checkout="$2" branch status reason
  if ! branch="$(git -C "$checkout" branch --show-current)"; then
    reason="cannot read its branch"
  elif [ -z "$branch" ]; then
    reason="has a detached HEAD"
  elif [ "$branch" != main ]; then
    reason="is on branch $branch, expected main"
  elif ! status="$(git -C "$checkout" status --porcelain --untracked-files=normal)"; then
    reason="cannot read its working tree status"
  elif [ -n "$status" ]; then
    reason="has local changes"
  else
    return 0
  fi
  echo "FAIL: $name: $checkout $reason. Skipped pull and installation. Make the change in ~/devs through a PR, then reset this clone to origin/main." >&2
  return 1
}

brief_drift() {
  local behind
  behind="$(git -C "$SKILLS_DIR" rev-list --count HEAD..origin/main 2>/dev/null)"
  case "$behind" in
    0) ;;
    '') echo "WARN: briefs: cannot compare $SKILLS_DIR with origin/main" >&2 ;;
    *) echo "WARN: briefs: $SKILLS_DIR is $behind commits behind origin/main" >&2 ;;
  esac
}
# workbench-start.sh gives this script each credential in its environment. It leaves a line here when 1Password did not answer.
OP_ENV_FAIL="$HOME/.local/state/digio-workbench/op-env.fail"
if [ -s "$OP_ENV_FAIL" ]; then cat "$OP_ENV_FAIL" >&2; failed=1; fi
# workbench-start.sh leaves a line here when the container does not have the machine id of its home.
MACHINE_ID_FAIL="$HOME/.local/state/digio-workbench/machine-id.fail"
if [ -s "$MACHINE_ID_FAIL" ]; then cat "$MACHINE_ID_FAIL" >&2; failed=1; fi
# With GH_TOKEN in the environment, gh needs no sign-in file. git asks gh for the token.
if [ -n "${GH_TOKEN:-}" ]; then
  gh auth setup-git || { echo "FAIL: gh: cannot set gh as the credential helper of git" >&2; failed=1; }
fi
if [ -d "$HOME/.digio" ]; then
  AUTH_ENV="$HOME/.digio/node-auth-token.sh"
  # shellcheck source=publish-node-auth-token.sh
  { . "$SCRIPT_DIR/publish-node-auth-token.sh" && publish_node_auth_token "$SCRIPT_DIR/node-auth-token.sh" "$AUTH_ENV"; } \
    || { echo "FAIL: npm auth: cannot write $AUTH_ENV" >&2; failed=1; }
fi

briefs_ready=0
if [ -e "$SKILLS_DIR/.git" ]; then
  if content_checkout_ready digio-michelin "$SKILLS_DIR"; then
    briefs_ready=1
    git -C "$SKILLS_DIR" pull -q --ff-only origin main || { echo "FAIL: digio-michelin refresh failed; the start uses the existing checkout" >&2; failed=1; }
    brief_drift
  else
    failed=1
  fi
else
  echo "FAIL: install-briefs: $SKILLS_DIR is missing; rerun post-create.sh" >&2
  failed=1
fi

skills_ready=0
if [ -e "$SKILL_REPO/.git" ]; then
  if content_checkout_ready digio-skills "$SKILL_REPO"; then
    skills_ready=1
    git -C "$SKILL_REPO" pull -q --ff-only origin main || { echo "FAIL: digio-skills refresh failed; the start uses the existing checkout" >&2; failed=1; }
  else
    failed=1
  fi
elif mkdir -p "$(dirname "$SKILL_REPO")" && git clone -q --branch main https://github.com/digio-nz/digio-skills.git "$SKILL_REPO"; then
  skills_ready=1
else
  echo "FAIL: digio-skills: cannot clone main into $SKILL_REPO" >&2
  failed=1
fi

if [ "$skills_ready" -eq 1 ]; then
  setup_skills() (
    set -e
    trap 'echo "FAIL: install-skills: $step failed" >&2' ERR
    step='removal of the links into ~/devs/digio-skills'
    for folder in "$HOME/.claude/skills" "$HOME/.codex/skills"; do
      mkdir -p "$folder"
      find "$folder" -maxdepth 1 -type l -lname '*/devs/digio-skills/skills/*' -delete
    done
    step='preset factory'
    bash "$SKILL_REPO/lib/install-skills.sh" apply factory
    step='SkillPort removal'
    if claude mcp get skillport >/dev/null 2>&1; then claude mcp remove --scope user skillport >/dev/null; fi
    if codex mcp get skillport >/dev/null 2>&1; then codex mcp remove skillport >/dev/null; fi
    for folder in "$HOME/.claude/skills" "$HOME/.agents/skills"; do
      [ ! -L "$folder/skill-search" ] || rm "$folder/skill-search"
    done
  )
  setup_skills
  skills_code=$?
  [ "$skills_code" -eq 0 ] || failed=1
  bash "$SKILL_REPO/skills/session-close/scripts/session-close.sh" apply >/dev/null || { echo "FAIL: session-close: the SessionEnd hook is not installed" >&2; failed=1; }
  history_env="${DIGIO_HISTORY_ENV:-$HOME/devs/digio-history/.env.local}"
  [ -n "${DIGIO_HISTORY_DATABASE_URL:-}" ] || [ -s "$history_env" ] \
    || echo "WARN: session export: no DIGIO_HISTORY_DATABASE_URL secret and no $history_env, so each session export fails" >&2
  bash "$SCRIPT_DIR/session-export-sweep.sh" start "$SKILL_REPO" \
    || { echo "session-export scheduler failed to start: session sweeps are not scheduled" >&2; failed=1; }
fi

if [ "$briefs_ready" -eq 1 ]; then
  bash "$SKILLS_DIR/scripts/install-briefs.sh" apply --quiet || failed=1
fi

bash "$SCRIPT_DIR/codex-plugins.sh" || failed=1
if command -v agy >/dev/null; then
  bash "$SCRIPT_DIR/agy-plugins.sh" || failed=1
else
  echo "agy: this image has no agy, so Antigravity gets no plugin"
fi

exit "$failed"
