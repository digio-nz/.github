#!/usr/bin/env bash
# git-worktree-guard.sh: a prune deletes the dead records of this home and keeps those of another machine, and every
# other command reaches the real git unchanged. Each case runs real git on a repository in a temp folder.
#   git-worktree-guard-selftest.sh                  the script of this checkout, with the git of this machine
#   git-worktree-guard-selftest.sh <guard> <real>   an installed guard, which must be the git on PATH, and its real git
set -euo pipefail
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
TEST_DIR="$(cd "$(mktemp -d)" && pwd -P)"
trap 'rm -rf "$TEST_DIR"' EXIT
for v in $(env | sed -n 's/^\(GIT_[A-Z0-9_]*\)=.*/\1/p'); do unset "$v"; done
export HOME="$TEST_DIR/home" GIT_CONFIG_GLOBAL=/dev/null
mkdir "$HOME"

fail() {
  echo "FAIL: git-worktree-guard: $*" >&2
  exit 1
}

if [ $# = 2 ]; then
  [ "$(command -v git)" = "$1" ] || fail "git is $(command -v git) on PATH, not the guard $1"
  real="$2"
else
  real="$(command -v git)"
  # In a workbench the git on PATH is the installed guard, and its real= line names the real git.
  installed="$(LC_ALL=C sed -n 's|^real=\(/.*\)|\1|p' "$real")"
  [ -z "$installed" ] || real="$installed"
  mkdir "$TEST_DIR/bin"
  sed "s|^real=.*|real='$real'|" "$DIR/git-worktree-guard.sh" > "$TEST_DIR/bin/git"
  chmod +x "$TEST_DIR/bin/git"
  PATH="$TEST_DIR/bin:$PATH"
fi

repo="$TEST_DIR/shared repo"
mine="$HOME/my worktree" host="$TEST_DIR/host/in use"
# A repository with a live worktree, a dead one of this home, and one of the host, whose folder moves out of sight.
new_repo() {
  rm -rf "$repo" "$HOME/live" "$mine" "$TEST_DIR/host" "$TEST_DIR/host-away"
  "$real" init -q "$repo"
  "$real" -C "$repo" -c user.name=t -c user.email=t@example.invalid commit -q --allow-empty -m one
  "$real" -C "$repo" worktree add -q -b live "$HOME/live"
  "$real" -C "$repo" worktree add -q -b mine "$mine"
  "$real" -C "$repo" worktree add -q -b host "$host"
  rm -rf "$mine"
  mv "$TEST_DIR/host" "$TEST_DIR/host-away"
}
has() { "$real" -C "$repo" worktree list --porcelain | grep -Fqx "worktree $1"; }
host_works() { mv "$TEST_DIR/host-away" "$TEST_DIR/host" && "$real" -C "$host" status >/dev/null 2>&1; }

# The fault that the guard stops: without this, the cases below could pass with a git that prunes nothing.
new_repo
"$real" -C "$repo" worktree prune
if host_works; then fail "the fixture does not show the fault: the real prune kept the record of the host"; fi

prune_keeps_host() {
  has "$mine" && fail "$1 kept the dead record of this home"
  has "$HOME/live" || fail "$1 deleted the record of a live worktree"
  has "$host" || fail "$1 deleted the record of the host"
  grep -Fq "kept the record of $host." "$TEST_DIR/err" || fail "$1 did not name the record that it kept: $(cat "$TEST_DIR/err")"
  host_works || fail "$1: the worktree of the host lost its repository"
}
new_repo
(cd "$repo" && git worktree prune) 2> "$TEST_DIR/err" || fail "a prune exited $?: $(cat "$TEST_DIR/err")"
prune_keeps_host "a prune"
# T3 Code adds the worktree again at the same path and branch after its prune.
git -C "$repo" worktree add -q "$mine" mine || fail "git could not add a worktree at the path of a pruned record"

new_repo
(cd / && git -c core.pager=cat -C "$repo" --no-pager worktree prune -v) 2> "$TEST_DIR/err" \
  || fail "a prune with options before the command exited $?: $(cat "$TEST_DIR/err")"
prune_keeps_host "a prune with options before the command"

new_repo
git -C "$repo" worktree prune --dry-run 2> "$TEST_DIR/err" || fail "a dry run exited $?"
has "$mine" || fail "a dry run deleted a record"
grep -Fq "would delete the record of $mine" "$TEST_DIR/err" || fail "a dry run did not name the record: $(cat "$TEST_DIR/err")"

if git -C "$repo" worktree prune --expire now 2> "$TEST_DIR/err"; then fail "prune --expire passed"; fi
has "$host" && has "$mine" || fail "prune --expire deleted a record"
grep -Fq "not '--expire'" "$TEST_DIR/err" || fail "prune --expire did not name the option: $(cat "$TEST_DIR/err")"

if git -C "$TEST_DIR" worktree prune 2>/dev/null; then fail "a prune outside a repository passed"; fi

# Every other command: the same output and exit code, and each argument whole.
[ "$(git --version)" = "$("$real" --version)" ] || fail "git --version differs"
[ "$(git -C "$repo" rev-parse HEAD)" = "$("$real" -C "$repo" rev-parse HEAD)" ] || fail "git rev-parse differs"
git -C "$repo" -c user.name=t -c user.email=t@example.invalid commit -q --allow-empty -m 'worktree prune  "two" words' -m ''
[ "$(git -C "$repo" log -1 --format=%B)" = 'worktree prune  "two" words' ] || fail "a commit message lost a word"
rc=0; git -C "$repo" show-ref --verify --quiet refs/heads/absent || rc=$?
[ "$rc" = 1 ] || fail "git show-ref gave the exit code $rc, not 1"
rc=0; git >/dev/null 2>&1 || rc=$?
[ "$rc" = 1 ] || fail "git with no command gave the exit code $rc, not 1"

# `git gc` prunes an old record with the git of its exec path, so only the setting stops it.
new_repo
find "$repo/.git/worktrees" -exec touch -d '1 year ago' {} + 2>/dev/null || find "$repo/.git/worktrees" -exec touch -t 202001010000 {} +
git -c gc.worktreePruneExpire=never -C "$repo" gc -q
has "$host" || fail "git gc deleted the record of the host"

echo "git-worktree-guard-selftest: ok"
