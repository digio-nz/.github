#!/usr/bin/env bash
# shellcheck disable=SC2016 # the fixture scripts expand their variables when they run
# The start scripts keep the workbench checkout current and link its skills.
set -euo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
HOOKS="$(cd "$DIR/../../hooks" && pwd -P)"
# A workbench has GH_TOKEN, and with it post-start.sh calls the stub gh, which refuses each auth command.
unset GH_TOKEN
TEST_DIR="$(mktemp -d)"
trap 'rm -rf "$TEST_DIR"' EXIT

fail() {
  echo "FAIL: $*" >&2
  exit 1
}

mkdir -p "$TEST_DIR/devcontainer"
cp "$DIR/post-create.sh" "$DIR/post-start.sh" "$DIR/git-hooks.sh" "$DIR/npm-auth.sh" \
  "$DIR/node-auth-token.sh" "$DIR/publish-node-auth-token.sh" "$TEST_DIR/devcontainer/"
printf '#!/usr/bin/env bash\nexit 0\n' > "$TEST_DIR/devcontainer/tailnet-start.sh"
printf '#!/usr/bin/env bash\necho "session-export-sweep.sh $*" >> "$CALLS"\n[ -z "${FAIL_session_export_scheduler:-}" ]\n' \
  > "$TEST_DIR/devcontainer/session-export-sweep.sh"
printf '#!/usr/bin/env bash\necho "humanlayer-daemon.sh $*" >> "$CALLS"\n' \
  > "$TEST_DIR/devcontainer/humanlayer-daemon.sh"
printf '#!/usr/bin/env bash\necho "claude-plugins.sh" >> "$CALLS"\n[ -z "${FAIL_claude_plugins:-}" ] || { echo "FAIL: claude-plugins: fixture" >&2; exit 1; }\n' \
  > "$TEST_DIR/devcontainer/claude-plugins.sh"
printf '#!/usr/bin/env bash\necho "codex-plugins.sh" >> "$CALLS"\n[ -z "${FAIL_codex_plugins:-}" ] || { echo "FAIL: codex-plugins: fixture" >&2; exit 1; }\n' \
  > "$TEST_DIR/devcontainer/codex-plugins.sh"
printf '#!/usr/bin/env bash\necho "agy-plugins.sh" >> "$CALLS"\n[ -z "${FAIL_agy_plugins:-}" ] || { echo "FAIL: agy-plugins: fixture" >&2; exit 1; }\n' \
  > "$TEST_DIR/devcontainer/agy-plugins.sh"

mkdir -p "$TEST_DIR/bin" "$TEST_DIR/skills-template/skills/fixture-skill/scripts" \
  "$TEST_DIR/skills-template/skills/session-close/scripts" "$TEST_DIR/skills-template/skills/egm-design/scripts" \
  "$TEST_DIR/skills-template/scripts"
for tool in node pnpm gh npm agy; do
  printf '#!/usr/bin/env bash\n[ "${1:-}" = auth ] && exit 1\necho stub-%s\n' "$tool" > "$TEST_DIR/bin/$tool"
  chmod +x "$TEST_DIR/bin/$tool"
done
printf '#!/usr/bin/env bash\necho "npm $*" >> "$CALLS"\n' > "$TEST_DIR/bin/npm"
cat > "$TEST_DIR/bin/cp" <<'STUB'
#!/usr/bin/env bash
if [ -n "${WATCH_HELPER_COPY:-}" ] && [ "${1##*/}" = node-auth-token.sh ]; then
  printf 'helper_version=partial\n' > "$2"
  BASH_ENV="$HOME/.digio/node-auth-token.sh" bash -c 'printf "%s\n" "${helper_version:-missing}"' > "$HOME/helper-during-copy"
  [ -z "${FAIL_HELPER_COPY:-}" ] || exit 1
fi
exec "$REAL_CP" "$@"
STUB
export REAL_CP REAL_GIT
REAL_CP="$(command -v cp)"
REAL_GIT="$(command -v git)"
cat > "$TEST_DIR/bin/git" <<'STUB'
#!/usr/bin/env bash
echo "git $*" >> "$CALLS"
if [ -n "${REAL_CONTENT_GIT:-}" ] && [ "${1:-}" = -C ]; then exec "$REAL_GIT" "$@"; fi
case "$*" in
  "config --global user.name"|"config --global user.email") [ -n "${GIT_IDENTITY:-}" ] || exit 1; echo "$GIT_IDENTITY" ;;
  *" branch --show-current") echo main ;;
  *" rev-list --count HEAD..origin/main") echo "${GIT_BEHIND:-0}" ;;
  "config --system --type=path --get core.hooksPath") [ -n "$GIT_SYSTEM_HOOKS" ] || exit 1; echo "$GIT_SYSTEM_HOOKS" ;;
esac
if [ "${1:-}" = clone ]; then
  target="${*: -1}"
  cp -R "$CLONE_SOURCE" "$target"
  mkdir -p "$target/.git"
fi
STUB
mkdir -p "$TEST_DIR/skills-template/lib"
cat > "$TEST_DIR/skills-template/lib/install-skills.sh" <<'STUB'
#!/usr/bin/env bash
root="$(cd "$(dirname "$0")/.." && pwd -P)"
echo "install-skills $root $*" >> "$CALLS"
[ "$*" = 'apply factory' ] || { echo "FAIL: install-skills: arguments: $*" >&2; exit 2; }
[ -z "${FAIL_skills:-}" ] || { echo "FAIL: install-skills: links claude_code: deploy refused" >&2; exit 1; }
for folder in "$HOME/.claude/skills" "$HOME/.codex/skills"; do
  find "$folder" -maxdepth 1 -type l -lname "$root/skills/*" -delete
  for skill in "$root/skills"/*/; do
    skill="${skill%/}"; link="$folder/${skill##*/}"
    if [ -L "$link" ] || [ -e "$link" ]; then echo "FAIL: install-skills: refusing to replace $link" >&2; exit 1; fi
    ln -s "$skill" "$link"
  done
done
STUB
# op inject resolves the one reference post-create may ask for, into the file it names.
cat > "$TEST_DIR/bin/op" <<'STUB'
#!/usr/bin/env bash
echo "op $*" >> "$CALLS"
[ -z "${FAIL_op:-}" ] || exit 1
# op run: the test run `-- true` fails while its count is at most OP_RUN_FAILS; a real run gives the command a value.
if [ "$1 $2" = "run --env-file" ] && [ -r "$3" ] && [ "$4" = -- ]; then
  shift 4
  if [ "$*" = true ]; then
    n=$(( $(cat "$OP_RUN_COUNT" 2>/dev/null || echo 0) + 1 )); echo "$n" > "$OP_RUN_COUNT"
    [ "$n" -gt "${OP_RUN_FAILS:-0}" ] || { echo "op: cannot reach 1Password (attempt $n)" >&2; exit 1; }
    exit 0
  fi
  # A real run fails before it starts the command while its count is at most OP_REAL_FAILS.
  n=$(( $(cat "$OP_RUN_COUNT.real" 2>/dev/null || echo 0) + 1 )); echo "$n" > "$OP_RUN_COUNT.real"
  [ "$n" -gt "${OP_REAL_FAILS:-0}" ] || { echo "op: connection reset" >&2; exit 6; }
  FIXTURE_SECRET=loaded exec "$@"
fi
[ "$1 $2 $3" = "inject --force --out-file" ] || exit 2
sed 's|{{ op://workbench/DIGIO_HISTORY_DATABASE_URL/credential }}|postgres://fixture-history|' > "$4"
STUB
for script in fixture-skill session-close egm-design; do
  printf '#!/usr/bin/env bash\necho "%s.sh $*" >> "$CALLS"\n' "$script" \
    > "$TEST_DIR/skills-template/skills/$script/scripts/$script.sh"
done
touch "$TEST_DIR/skills-template/package.json"
chmod +x "$TEST_DIR/bin/"* "$TEST_DIR/skills-template/skills/"*/scripts/*.sh
printf '#!/usr/bin/env bash\n[ -z "${FAIL_nix_setup:-}" ] || { echo "FAIL: nix: fixture" >&2; exit 1; }\n' > "$TEST_DIR/bin/nix-setup.sh"
chmod +x "$TEST_DIR/bin/nix-setup.sh"
export PATH="$TEST_DIR/bin:$PATH" CALLS="$TEST_DIR/calls" CLONE_SOURCE="$TEST_DIR/skills-template"
# A workbench shell inherits these from its own start.
unset OP_SERVICE_ACCOUNT_TOKEN WORKBENCH_OP_ENV_LOADED
unset DIGIO_SKILLS_ROOT CLAUDE_CONFIG_DIR CODESPACES CODESPACE_VSCODE_FOLDER DIGIO_HISTORY_DATABASE_URL DIGIO_HISTORY_ENV GIT_IDENTITY GIT_BEHIND
# The image names its baked hooks in the system gitconfig; a case that wants none passes an empty value.
export GIT_SYSTEM_HOOKS="$HOOKS/shims"
# A Codespace or workbench running this test has a real /workspaces; a case that wants one passes its own.
export DIGIO_WORKSPACES="$TEST_DIR/no-workspaces"

fixture_home() {
  local home="$TEST_DIR/home-$1"
  mkdir -p "$home/.digio/michelin/.git"
  mkdir -p "$home/.digio/michelin/scripts"
  cat > "$home/.digio/michelin/scripts/install-briefs.sh" <<'STUB'
#!/usr/bin/env bash
echo "install-briefs.sh $*" >> "$CALLS"
[ -z "${FAIL_briefs:-}" ] || { echo "FAIL: install-briefs: fixture brief refused" >&2; exit 1; }
STUB
  echo "$home"
}

: > "$CALLS"
home="$(fixture_home post-create)"
HOME="$home" bash "$TEST_DIR/devcontainer/post-create.sh" > "$TEST_DIR/out" 2>&1 \
  || fail "post-create failed: $(cat "$TEST_DIR/out")"
! grep -Eq 'install-skills|install-briefs' "$CALLS" \
  || fail "post-create configured skills: $(cat "$CALLS")"
grep -Fxq "git config --system --type=path --get core.hooksPath" "$CALLS" \
  || fail "post-create did not check the system hooksPath: $(cat "$CALLS")"
! grep -Eq '^git config --global (--add |--replace-all )?core\.hooksPath ' "$CALLS" \
  || fail "post-create set a global hooksPath, which overrides the image's hooks: $(cat "$CALLS")"
if HOME="$home" GIT_SYSTEM_HOOKS='' bash "$TEST_DIR/devcontainer/post-create.sh" > "$TEST_DIR/out" 2>&1; then
  fail "post-create exited 0 with no hooksPath in effect"
fi
grep -Fq "hooks: core.hooksPath is 'unset' and has no pre-push hook; git push is not guarded" "$TEST_DIR/out" \
  || fail "post-create did not name the missing hooksPath: $(cat "$TEST_DIR/out")"
grep -q '^workbench ready' "$TEST_DIR/out" || fail "post-create stopped at the failed hooks check: $(cat "$TEST_DIR/out")"
grep -Fq "WARN: session export: $home/devs/digio-history is missing" "$TEST_DIR/out" \
  || fail "post-create did not warn that digio-history is missing: $(cat "$TEST_DIR/out")"

# A first start: ~/devs is not linked yet, so the history file goes to the workspace disk.
: > "$CALLS"
home="$(fixture_home history-write)"; ws="$TEST_DIR/ws-history"; mkdir -p "$ws/devs/digio-history"
HOME="$home" DIGIO_WORKSPACES="$ws" bash "$TEST_DIR/devcontainer/post-create.sh" > "$TEST_DIR/out" 2>&1 \
  || fail "post-create failed writing the history file: $(cat "$TEST_DIR/out")"
[ "$(cat "$ws/devs/digio-history/.env.local" 2>/dev/null)" = "DATABASE_URL=postgres://fixture-history" ] \
  || fail "post-create did not write DATABASE_URL from 1Password: $(cat "$TEST_DIR/out") $(cat "$CALLS")"
! grep -q fixture-history "$TEST_DIR/out" || fail "post-create printed the database URL"
: > "$CALLS"
HOME="$home" DIGIO_WORKSPACES="$ws" bash "$TEST_DIR/devcontainer/post-create.sh" > "$TEST_DIR/out" 2>&1 || fail "post-create failed with a history file"
! grep -q '^op ' "$CALLS" || fail "post-create read 1Password when the history file exists: $(cat "$CALLS")"
rm "$ws/devs/digio-history/.env.local"
HOME="$home" DIGIO_WORKSPACES="$ws" DIGIO_HISTORY_DATABASE_URL=set bash "$TEST_DIR/devcontainer/post-create.sh" > "$TEST_DIR/out" 2>&1 \
  || fail "post-create failed with the history secret"
! grep -q '^op ' "$CALLS" && [ ! -e "$ws/devs/digio-history/.env.local" ] || fail "post-create wrote the history file when the secret is set"
if HOME="$home" DIGIO_WORKSPACES="$ws" FAIL_op=1 bash "$TEST_DIR/devcontainer/post-create.sh" > "$TEST_DIR/out" 2>&1; then :; else
  fail "post-create failed when op could not read the history URL; it warns only: $(cat "$TEST_DIR/out")"
fi
grep -Fq "WARN: session export: op cannot read op://workbench/DIGIO_HISTORY_DATABASE_URL/credential" "$TEST_DIR/out" \
  || fail "post-create did not warn that op cannot read the history URL: $(cat "$TEST_DIR/out")"
[ ! -e "$ws/devs/digio-history/.env.local" ] || fail "post-create left a history file when op failed"

: > "$CALLS"
home="$(fixture_home post-start-clone)"
HOME="$home" bash "$TEST_DIR/devcontainer/post-start.sh" > "$TEST_DIR/out" 2>&1 \
  || fail "post-start failed after a fresh clone: $(cat "$TEST_DIR/out")"
grep -Fq "git clone -q --branch main https://github.com/digio-nz/digio-skills.git $home/.digio/skills" "$CALLS" \
  || fail "post-start did not clone digio-skills into ~/.digio/skills: $(cat "$CALLS")"
[ ! -e "$home/devs/digio-skills" ] || fail "post-start made a working clone in ~/devs"
if [ "$(grep -c '^install-briefs.sh ' "$CALLS")" != 1 ] || ! grep -Fxq 'install-briefs.sh apply --quiet' "$CALLS"; then
  fail "post-start must apply briefs once without extra flags: $(cat "$CALLS")"
fi
! grep -q '^npm ' "$CALLS" || fail "post-start installs packages outside install-skills.sh"
for script in fixture-skill session-close egm-design; do
  [ "$(readlink "$home/.claude/skills/$script")" = "$home/.digio/skills/skills/$script" ] \
    && [ "$(readlink "$home/.codex/skills/$script")" = "$home/.digio/skills/skills/$script" ] \
    || fail "post-start did not link $script from ~/.digio/skills"
done
grep -Fxq "install-skills $home/.digio/skills apply factory" "$CALLS" \
  || fail "post-start did not install the factory preset: $(cat "$CALLS")"
[ -d "$home/.claude/skills" ] && [ -d "$home/.codex/skills" ] || fail "post-start did not make the skills folders that the deploy needs"
grep -Fxq "session-export-sweep.sh start $home/.digio/skills" "$CALLS" \
  || fail "post-start did not schedule session exports from the skills checkout"
grep -Fxq "egm-design.sh apply" "$CALLS" || fail "post-start did not apply the egm-design hook: $(cat "$CALLS")"
! grep -q "humanlayer-daemon.sh" "$CALLS" || fail "post-start started the HumanLayer daemon: $(cat "$CALLS")"
[ "$(grep -c '^install-skills ' "$CALLS")" = 1 ] || fail "post-start must install skills once: $(cat "$CALLS")"
if ! { grep -Fxq "git config --global user.name digbycampbell" "$CALLS" \
  && grep -Fxq "git config --global user.email 96467498+digbycampbell@users.noreply.github.com" "$CALLS"; }; then
  fail "post-start did not set the hidden-email git identity: $(cat "$CALLS")"
fi
! grep -q '^WARN: briefs' "$TEST_DIR/out" || fail "post-start warned about a clean, current brief checkout: $(cat "$TEST_DIR/out")"
grep -Fq "WARN: session export: no DIGIO_HISTORY_DATABASE_URL secret and no $home/devs/digio-history/.env.local" "$TEST_DIR/out" \
  || fail "post-start did not warn that session exports have no store: $(cat "$TEST_DIR/out")"

check_helper_copy() {
  local script="$1" expected="$2" outcome="$3" home helper status=0 fail_copy=
  home="$(fixture_home "$script-copy-$expected-$outcome")"
  helper="$home/.digio/node-auth-token.sh"
  if [ "$expected" = old ]; then printf 'helper_version=old\n' > "$helper"; fi
  if [ "$outcome" = failure ]; then fail_copy=1; fi
  HOME="$home" WATCH_HELPER_COPY=1 FAIL_HELPER_COPY="$fail_copy" \
    bash "$TEST_DIR/devcontainer/$script.sh" > "$TEST_DIR/out" 2>&1 || status=$?
  [ "$(cat "$home/helper-during-copy")" = "$expected" ] || fail "$script exposed a partial helper during $outcome"
  if [ "$outcome" = success ]; then
    if [ "$status" != 0 ] || ! cmp -s "$DIR/node-auth-token.sh" "$helper"; then
      fail "$script did not publish the copied helper"
    fi
  else
    if [ "$status" != 1 ] || ! grep -Fq "npm auth: cannot write $helper" "$TEST_DIR/out"; then
      fail "$script did not report a failed copy"
    fi
    if [ "$expected" = old ]; then
      grep -Fxq 'helper_version=old' "$helper" || fail "$script did not retain the previous helper"
    else
      [ ! -e "$helper" ] || fail "$script published a failed first copy"
    fi
  fi
  [ -z "$(find "$home/.digio" -name 'node-auth-token.sh.*')" ] || fail "$script left a temporary helper after $outcome"
}

for outcome in success failure; do
  check_helper_copy post-create missing "$outcome"
  check_helper_copy post-create old "$outcome"
  check_helper_copy post-start old "$outcome"
done

: > "$CALLS"
home="$(fixture_home post-start-pull)"
cp -R "$TEST_DIR/skills-template" "$home/.digio/skills"
mkdir -p "$home/.digio/skills/.git"
HOME="$home" bash "$TEST_DIR/devcontainer/post-start.sh" > "$TEST_DIR/out" 2>&1 \
  || fail "post-start failed with an existing checkout: $(cat "$TEST_DIR/out")"
if ! { grep -Fxq "git -C $home/.digio/skills pull -q --ff-only --no-recurse-submodules origin main" "$CALLS" && ! grep -q '^git clone' "$CALLS"; }; then
  fail "post-start did not pull the existing skills checkout: $(cat "$CALLS")"
fi

# DIGIO_SKILLS_ROOT through a link: npm and the deploy get the physical path.
: > "$CALLS"
home="$(fixture_home skills-root-link)"
cp -R "$TEST_DIR/skills-template" "$home/skills-real"; mkdir -p "$home/skills-real/.git"; ln -s "$home/skills-real" "$home/skills-link"
HOME="$home" DIGIO_SKILLS_ROOT="$home/skills-link" bash "$TEST_DIR/devcontainer/post-start.sh" > "$TEST_DIR/out" 2>&1 \
  || fail "post-start failed with DIGIO_SKILLS_ROOT through a link: $(cat "$TEST_DIR/out")"
grep -Fxq "install-skills $home/skills-real apply factory" "$CALLS" \
  || fail "post-start did not use the installed clone: $(cat "$CALLS")"

: > "$CALLS"
home="$(fixture_home identity-kept)"
mkdir -p "$home/devs/digio-history"; echo DATABASE_URL=x > "$home/devs/digio-history/.env.local"
HOME="$home" GIT_IDENTITY=someone \
  bash "$TEST_DIR/devcontainer/post-start.sh" > "$TEST_DIR/out" 2>&1 || fail "post-start failed with a git identity: $(cat "$TEST_DIR/out")"
! grep -Eq '^git config --global user\.(name|email) ' "$CALLS" || fail "post-start replaced an existing git identity: $(cat "$CALLS")"
! grep -q 'WARN: session export' "$TEST_DIR/out" || fail "post-start warned about session export with a history file: $(cat "$TEST_DIR/out")"

home="$(fixture_home briefs-behind)"
HOME="$home" GIT_BEHIND=3 bash "$TEST_DIR/devcontainer/post-start.sh" > "$TEST_DIR/out" 2>&1 \
  || fail "post-start failed on a brief checkout behind main: $(cat "$TEST_DIR/out")"
grep -Fq "WARN: briefs: $home/.digio/michelin is 3 commits behind origin/main" "$TEST_DIR/out" || fail "post-start did not warn that the briefs are behind: $(cat "$TEST_DIR/out")"

init_content_checkout() {
  local repo="$1"
  rmdir "$repo/.git"
  "$REAL_GIT" init -q -b main "$repo"
  "$REAL_GIT" -C "$repo" add .
  "$REAL_GIT" -C "$repo" -c core.hooksPath=/dev/null -c commit.gpgsign=false \
    -c user.name=Fixture -c user.email=fixture@example.invalid commit -qm fixture
  "$REAL_GIT" clone -q --bare "$repo" "$repo-origin.git"
  "$REAL_GIT" -C "$repo" remote add origin "$repo-origin.git"
  "$REAL_GIT" -C "$repo" fetch -q origin
  "$REAL_GIT" -C "$repo" branch -q --set-upstream-to=origin/main
}

home="$(fixture_home post-create-dirty-topic)"
checkout="$home/.digio/michelin"
init_content_checkout "$checkout"
"$REAL_GIT" -C "$checkout" switch -qc topic --track origin/main
before="$("$REAL_GIT" -C "$checkout" rev-parse HEAD)"
ahead="$("$REAL_GIT" -C "$checkout" -c user.name=Fixture -c user.email=fixture@example.invalid \
  commit-tree 'HEAD^{tree}' -p "$before" -m advance)"
"$REAL_GIT" -C "$checkout" -c core.hooksPath=/dev/null push -q origin "$ahead:refs/heads/main"
printf '# local edit\n' >> "$checkout/scripts/install-briefs.sh"
: > "$CALLS"
HOME="$home" REAL_CONTENT_GIT=1 bash "$TEST_DIR/devcontainer/post-create.sh" > "$TEST_DIR/out" 2>&1 \
  || fail "post-create did not leave the dirty topic to post-start: $(cat "$TEST_DIR/out")"
[ "$("$REAL_GIT" -C "$checkout" rev-parse HEAD)" = "$before" ] || fail "post-create advanced the dirty topic branch"
! grep -Fq "git -C $checkout pull" "$CALLS" || fail "post-create pulled an existing checkout"
grep -Fxq "# local edit" "$checkout/scripts/install-briefs.sh" || fail "post-create lost a local edit"

for clone in michelin skills; do
  for state in branch detached tracked untracked; do
    home="$(fixture_home "content-$clone-$state")"
    cp -R "$TEST_DIR/skills-template" "$home/.digio/skills"
    mkdir "$home/.digio/skills/.git"
    init_content_checkout "$home/.digio/michelin"
    init_content_checkout "$home/.digio/skills"
    checkout="$home/.digio/$clone"
    case "$state" in
      branch) "$REAL_GIT" -C "$checkout" switch -qc topic --track origin/main; reason='is on branch topic' ;;
      detached) "$REAL_GIT" -C "$checkout" switch -q --detach; reason='has a detached HEAD' ;;
      tracked)
        tracked="$("$REAL_GIT" -C "$checkout" ls-files | sed -n '1p')"
        printf '# local edit\n' >> "$checkout/$tracked"
        reason='has local changes'
        ;;
      untracked)
        "$REAL_GIT" -C "$checkout" config status.showUntrackedFiles no
        touch "$checkout/local"
        reason='has local changes'
        ;;
    esac
    : > "$CALLS"
    if HOME="$home" REAL_CONTENT_GIT=1 bash "$TEST_DIR/devcontainer/post-start.sh" > "$TEST_DIR/out" 2>&1; then
      fail "post-start accepted $clone in state $state"
    fi
    grep -Fq "FAIL: digio-$clone: $checkout $reason" "$TEST_DIR/out" \
      || fail "post-start did not name $clone and state $state: $(cat "$TEST_DIR/out")"
    grep -Fq 'Make the change in ~/devs through a PR, then reset this clone to origin/main.' "$TEST_DIR/out" \
      || fail "post-start gave no recovery steps for $clone in state $state"
    ! grep -Fq "git -C $checkout pull" "$CALLS" || fail "post-start pulled $clone in state $state"
    if [ "$clone" = michelin ]; then
      ! grep -q '^install-briefs.sh ' "$CALLS" || fail "post-start installed briefs from $state Michelin"
      grep -Fq "install-skills $home/.digio/skills apply factory" "$CALLS" || fail "post-start skipped clean skills"
    else
      ! grep -Eq '^(install-skills|session-close.sh|egm-design.sh|session-export-sweep.sh) ' "$CALLS" \
        || fail "post-start ran skills steps from a $state checkout"
      grep -Fxq 'install-briefs.sh apply --quiet' "$CALLS" || fail "post-start skipped clean briefs"
    fi
    grep -Fxq 'codex-plugins.sh' "$CALLS" || fail "post-start skipped the remaining startup step"
  done
done

# A start that stopped between the pull and the installer leaves a submodule at its old pin.
board="$TEST_DIR/board"
board_git() { "$REAL_GIT" -C "$1" -c core.hooksPath=/dev/null -c commit.gpgsign=false -c protocol.file.allow=always \
  -c user.name=Fixture -c user.email=fixture@example.invalid "${@:2}"; }
"$REAL_GIT" init -q -b main "$board"
echo one > "$board/file"
board_git "$board" add file; board_git "$board" commit -qm one
for state in clean edited; do
  home="$(fixture_home "content-submodule-$state")"
  cp -R "$TEST_DIR/skills-template" "$home/.digio/skills"
  mkdir "$home/.digio/skills/.git"
  init_content_checkout "$home/.digio/michelin"
  init_content_checkout "$home/.digio/skills"
  checkout="$home/.digio/skills"
  board_git "$checkout" submodule --quiet add "$board" external/board
  board_git "$checkout" commit -qm board
  board_git "$board" commit -q --allow-empty -m next
  board_git "$checkout" update-index --cacheinfo "160000,$("$REAL_GIT" -C "$board" rev-parse HEAD),external/board"
  board_git "$checkout" commit -qm 'move the pin'
  board_git "$checkout" push -q origin main
  [ "$state" = clean ] || echo edit > "$checkout/external/board/file"
  : > "$CALLS"
  code=0
  HOME="$home" REAL_CONTENT_GIT=1 bash "$TEST_DIR/devcontainer/post-start.sh" > "$TEST_DIR/out" 2>&1 || code=$?
  if [ "$state" = clean ]; then
    [ "$code" = 0 ] || fail "post-start refused a clean submodule at its old pin: $(cat "$TEST_DIR/out")"
    grep -Fq "install-skills $checkout apply factory" "$CALLS" || fail "post-start did not run the installer that moves a submodule to its pin"
  else
    [ "$code" != 0 ] || fail "post-start accepted an edit in a submodule"
    grep -Fq "FAIL: digio-skills: $checkout has local changes" "$TEST_DIR/out" || fail "post-start did not name the clone with an edit in a submodule: $(cat "$TEST_DIR/out")"
    grep -Fxq edit "$checkout/external/board/file" || fail "post-start lost an edit in a submodule"
  fi
done

: > "$CALLS"
home="$(fixture_home hooks-none)"
if HOME="$home" GIT_SYSTEM_HOOKS='' \
  bash "$TEST_DIR/devcontainer/post-start.sh" > "$TEST_DIR/out" 2>&1; then
  fail "post-start exited 0 with no hooksPath in effect"
fi
grep -Fq "git push is not guarded" "$TEST_DIR/out" || fail "post-start did not name the missing hooksPath: $(cat "$TEST_DIR/out")"
grep -Fq 'install-briefs.sh apply' "$CALLS" || fail "post-start stopped at the failed hooks check"

home="$TEST_DIR/home-no-michelin"; mkdir -p "$home"
if HOME="$home" FAIL_nix_setup=1 bash "$TEST_DIR/devcontainer/post-start.sh" > "$TEST_DIR/out" 2>&1; then fail "post-start hid a failed nix-setup.sh"; fi
grep -Fxq "FAIL: nix: fixture" "$TEST_DIR/out" || fail "post-start did not print the fault of nix-setup.sh: $(cat "$TEST_DIR/out")"
mkdir -p "$home/.local/state/digio-workbench"; echo "FAIL: machine-id: fixture" > "$home/.local/state/digio-workbench/machine-id.fail"
HOME="$home" bash "$TEST_DIR/devcontainer/post-start.sh" > "$TEST_DIR/out" 2>&1 || true
grep -Fxq "FAIL: machine-id: fixture" "$TEST_DIR/out" || fail "post-start did not print the line of machine-id.fail: $(cat "$TEST_DIR/out")"
rm "$home/.local/state/digio-workbench/machine-id.fail"
if HOME="$home" bash "$TEST_DIR/devcontainer/post-start.sh" > "$TEST_DIR/out" 2>&1; then fail "post-start accepted missing Michelin"; fi
grep -Fq "FAIL: install-briefs: $home/.digio/michelin is missing" "$TEST_DIR/out" || fail "post-start did not warn that the briefs are missing: $(cat "$TEST_DIR/out")"

: > "$CALLS"
home="$(fixture_home skills-failure)"
if HOME="$home" FAIL_skills=1 bash "$TEST_DIR/devcontainer/post-start.sh" > "$TEST_DIR/out" 2>&1; then
  fail "post-start exited 0 when the skills deploy failed"
fi
grep -Fxq 'FAIL: install-skills: links claude_code: deploy refused' "$TEST_DIR/out" \
  || fail "post-start did not name the failed skills deploy: $(cat "$TEST_DIR/out")"
grep -Fq 'install-briefs.sh apply' "$CALLS" || fail "post-start stopped before installing briefs"

: > "$CALLS"
home="$(fixture_home brief-failure)"
if HOME="$home" FAIL_briefs=1 bash "$TEST_DIR/devcontainer/post-start.sh" > "$TEST_DIR/out" 2>&1; then
  fail "post-start accepted a failed brief writer"
fi
grep -Fxq 'FAIL: install-briefs: fixture brief refused' "$TEST_DIR/out" || fail "the brief failure was hidden"
grep -Fxq "install-skills $home/.digio/skills apply factory" "$CALLS" || fail "the brief failure stopped skills"

: > "$CALLS"
home="$(fixture_home scheduler-failure)"
if HOME="$home" FAIL_session_export_scheduler=1 \
  bash "$TEST_DIR/devcontainer/post-start.sh" > "$TEST_DIR/out" 2>&1; then
  fail "post-start exited 0 when the session-export scheduler failed"
fi
grep -Fq 'session-export scheduler failed to start' "$TEST_DIR/out" \
  || fail "post-start did not name the failed session-export scheduler"
grep -Fxq claude-plugins.sh "$CALLS" || fail "post-start did not run claude-plugins.sh"
: > "$CALLS"
if HOME="$home" FAIL_claude_plugins=1 bash "$TEST_DIR/devcontainer/post-start.sh" > "$TEST_DIR/out" 2>&1; then
  fail "post-start exited 0 when Claude Code did not have the plugins at their pins"
fi
grep -Fxq 'FAIL: claude-plugins: fixture' "$TEST_DIR/out" || fail "post-start did not print the fault of claude-plugins.sh: $(cat "$TEST_DIR/out")"
grep -Fxq codex-plugins.sh "$CALLS" || fail "post-start skipped codex-plugins.sh after the fault of claude-plugins.sh"
if HOME="$home" FAIL_codex_plugins=1 bash "$TEST_DIR/devcontainer/post-start.sh" > "$TEST_DIR/out" 2>&1; then
  fail "post-start exited 0 when Codex did not get the plugins"
fi
grep -Fxq 'FAIL: codex-plugins: fixture' "$TEST_DIR/out" || fail "post-start did not print the fault of codex-plugins.sh: $(cat "$TEST_DIR/out")"
grep -Fxq agy-plugins.sh "$CALLS" || fail "post-start did not run agy-plugins.sh"
# A workbench has its own agy on PATH, so a copy of links without agy takes the place of each folder that holds one.
no_agy_path=""
IFS=: read -ra path_dirs <<< "$PATH"
for i in "${!path_dirs[@]}"; do
  dir="${path_dirs[$i]}"
  if [ -e "$dir/agy" ]; then
    mkdir -p "$TEST_DIR/no-agy/$i"
    ln -s "$dir"/* "$TEST_DIR/no-agy/$i/"
    dir="$TEST_DIR/no-agy/$i"
    rm "$dir/agy"
  fi
  no_agy_path="$no_agy_path${no_agy_path:+:}$dir"
done
: > "$CALLS"
HOME="$home" PATH="$no_agy_path" bash "$TEST_DIR/devcontainer/post-start.sh" > "$TEST_DIR/out" 2>&1 || true
! grep -Fxq agy-plugins.sh "$CALLS" || fail "post-start ran agy-plugins.sh in an image with no agy"
grep -Fxq 'agy: this image has no agy, so Antigravity gets no plugin' "$TEST_DIR/out" || fail "post-start did not say that the image has no agy: $(cat "$TEST_DIR/out")"
if HOME="$home" FAIL_agy_plugins=1 bash "$TEST_DIR/devcontainer/post-start.sh" > "$TEST_DIR/out" 2>&1; then
  fail "post-start exited 0 when Antigravity did not get the plugins"
fi
grep -Fxq 'FAIL: agy-plugins: fixture' "$TEST_DIR/out" || fail "post-start did not print the fault of agy-plugins.sh: $(cat "$TEST_DIR/out")"

: > "$CALLS"
start_with_workspaces() { # <home> <workspaces>
  HOME="$1" DIGIO_WORKSPACES="$2" \
    bash "$TEST_DIR/devcontainer/post-start.sh" > "$TEST_DIR/out" 2>&1
}
: > "$CALLS"
home="$(fixture_home devs-fresh)"; ws="$TEST_DIR/ws-fresh"; mkdir -p "$ws"
start_with_workspaces "$home" "$ws" || fail "post-start failed with a workspace disk: $(cat "$TEST_DIR/out")"
[ "$(readlink "$home/devs")" = "$ws/devs" ] || fail "post-start did not link ~/devs to the workspace devs folder"
[ -z "$(ls -A "$ws/devs")" ] || fail "post-start put a repo in the workspace devs folder: $(ls -A "$ws/devs")"
! grep -q "insteadOf" "$CALLS" || fail "post-start routed git over HTTPS outside a Codespace"

home="$(fixture_home devs-move)"; ws="$TEST_DIR/ws-move"; mkdir -p "$ws" "$home/devs"
mkdir -p "$home/devs/digio-notes/.git"
start_with_workspaces "$home" "$ws" || fail "post-start failed to move ~/devs: $(cat "$TEST_DIR/out")"
[ "$(readlink "$home/devs")" = "$ws/devs" ] && [ -d "$ws/devs/digio-notes/.git" ] || fail "post-start did not move ~/devs into the workspace devs folder"

home="$(fixture_home devs-clash)"; ws="$TEST_DIR/ws-clash"; mkdir -p "$ws/devs/digio-notes" "$home/devs/digio-notes"
if start_with_workspaces "$home" "$ws"; then fail "post-start exited 0 when ~/devs and the workspace disk both had digio-notes"; fi
grep -Fq "move $home/devs/digio-notes by hand" "$TEST_DIR/out" || fail "post-start did not name the clash: $(cat "$TEST_DIR/out")"
[ -d "$home/devs" ] && [ ! -L "$home/devs" ] || fail "post-start changed ~/devs despite the clash"

home="$(fixture_home devs-elsewhere)"; ws="$TEST_DIR/ws-elsewhere"; mkdir -p "$ws" "$TEST_DIR/other"; ln -s "$TEST_DIR/other" "$home/devs"
if start_with_workspaces "$home" "$ws"; then fail "post-start exited 0 when ~/devs linked elsewhere"; fi
grep -Fq "links to $TEST_DIR/other, not $ws/devs" "$TEST_DIR/out" || fail "post-start did not name the wrong link"

home="$(fixture_home devs-repoint)"; ws="$TEST_DIR/ws-repoint"; mkdir -p "$ws"; ln -s "$ws" "$home/devs"
start_with_workspaces "$home" "$ws" || fail "post-start failed to re-point an old ~/devs link: $(cat "$TEST_DIR/out")"
[ "$(readlink "$home/devs")" = "$ws/devs" ] || fail "post-start did not re-point ~/devs from the workspace root to its devs folder"

: > "$CALLS"
home="$(fixture_home devs-own)"; ws="$TEST_DIR/ws-own"; mkdir -p "$ws/example-repo"
CODESPACES=true CODESPACE_VSCODE_FOLDER="$ws/example-repo" start_with_workspaces "$home" "$ws" \
  || fail "post-start failed in a Codespace: $(cat "$TEST_DIR/out")"
[ "$(readlink "$ws/devs/example-repo")" = "$ws/example-repo" ] || fail "post-start did not link the codespace's own repo into devs"
grep -Fq 'git config --global url.https://github.com/.insteadOf git@github.com:' "$CALLS" \
  || fail "post-start did not route git@github.com: over HTTPS in a Codespace: $(cat "$CALLS")"

home="$(fixture_home logins-desk)"; ws="$TEST_DIR/ws-logins-desk"; mkdir -p "$ws"
start_with_workspaces "$home" "$ws" || fail "post-start failed at a desk: $(cat "$TEST_DIR/out")"
[ ! -L "$home/.codex" ] && [ ! -e "$ws/.home" ] || fail "post-start moved logins outside a Codespace"

home="$(fixture_home logins-fresh)"; ws="$TEST_DIR/ws-logins-fresh"; mkdir -p "$ws"
CODESPACES=true start_with_workspaces "$home" "$ws" || fail "post-start failed to keep logins: $(cat "$TEST_DIR/out")"
[ "$(readlink "$home/.codex")" = "$ws/.home/codex" ] && [ "$(readlink "$home/.humanlayer/riptide")" = "$ws/.home/humanlayer-riptide" ] \
  || fail "post-start did not link the Codex and HumanLayer folders to the kept disk"
[ -n "$(find "$ws/.home" -maxdepth 0 -perm 700)" ] || fail "the login store is not private"

home="$(fixture_home logins-move)"; ws="$TEST_DIR/ws-logins-move"; mkdir -p "$ws" "$home/.codex"; echo login > "$home/.codex/auth.json"
CODESPACES=true start_with_workspaces "$home" "$ws" || fail "post-start failed to move a login: $(cat "$TEST_DIR/out")"
[ "$(cat "$ws/.home/codex/auth.json")" = login ] && [ -L "$home/.codex" ] || fail "post-start did not move an existing login onto the kept disk"

home="$(fixture_home logins-kept)"; ws="$TEST_DIR/ws-logins-kept"; mkdir -p "$ws/.home/codex" "$home/.codex"
echo kept > "$ws/.home/codex/auth.json"; echo fresh > "$home/.codex/config.toml"
CODESPACES=true start_with_workspaces "$home" "$ws" || fail "post-start failed with a kept login: $(cat "$TEST_DIR/out")"
if ! { [ "$(cat "$home/.codex/auth.json")" = kept ] && ls "$ws/.home"/replaced-codex-*/config.toml >/dev/null 2>&1; }; then
  fail "post-start did not keep the kept login and set the fresh folder aside"
fi

home="$(fixture_home logins-elsewhere)"; ws="$TEST_DIR/ws-logins-elsewhere"; mkdir -p "$ws" "$TEST_DIR/codex-other"; ln -s "$TEST_DIR/codex-other" "$home/.codex"
if CODESPACES=true start_with_workspaces "$home" "$ws"; then fail "post-start exited 0 when ~/.codex linked elsewhere"; fi
grep -Fq "links to $TEST_DIR/codex-other, not $ws/.home/codex" "$TEST_DIR/out" || fail "post-start did not name the wrong login link"

# A rebuild keeps only the workspace disk: the second start, in an empty home, finds the repos and logins there.
: > "$CALLS"
home="$(fixture_home rebuild)"; ws="$TEST_DIR/ws-rebuild"; mkdir -p "$ws/example-repo" "$home/.codex"; echo login > "$home/.codex/auth.json"
CODESPACES=true CODESPACE_VSCODE_FOLDER="$ws/example-repo" start_with_workspaces "$home" "$ws" \
  || fail "post-start failed before the rebuild: $(cat "$TEST_DIR/out")"
mkdir "$ws/devs/digio-notes"; echo work > "$ws/devs/digio-notes/uncommitted.txt"
rm -rf "$home"; home="$(fixture_home rebuild)"
: > "$CALLS"
CODESPACES=true CODESPACE_VSCODE_FOLDER="$ws/example-repo" start_with_workspaces "$home" "$ws" \
  || fail "post-start failed after the rebuild: $(cat "$TEST_DIR/out")"
[ "$(cat "$home/devs/digio-notes/uncommitted.txt" 2>/dev/null)" = work ] || fail "the rebuild lost work in ~/devs"
[ "$(readlink "$ws/devs/example-repo")" = "$ws/example-repo" ] || fail "the rebuild lost the link to the codespace's own repo"
[ "$(cat "$home/.codex/auth.json" 2>/dev/null)" = login ] || fail "the rebuild lost the Codex login"
grep -Fq "git clone -q --branch main https://github.com/digio-nz/digio-skills.git $home/.digio/skills" "$CALLS" \
  || fail "after the rebuild post-start did not clone digio-skills into the new home: $(cat "$CALLS")"

# The image's CMD, where no dev container tool runs the slots: post-create.sh, then post-start.sh, in the background, then the command.
cmd_start() { # <home> [post-create exit]: run workbench-start.sh with stub start scripts; waits for its log
  local h="$1" s="$1/.digio/github/image/scripts"
  if [ -n "${2:-}" ]; then
    mkdir -p "$s" "$h/.digio/github/.git"
    printf 'echo "create $BASH_ENV" >> "%s/order"; exit %s\n' "$h" "$2" > "$s/post-create.sh"
    printf 'echo start >> "%s/order"\n' "$h" > "$s/post-start.sh"
  fi
  HOME="$h" bash "$DIR/workbench-start.sh" sh -c 'echo "command $WORKBENCH" >> "$HOME/order"' || return 1
  for _ in $(seq 50); do grep -q '^start: exit' "$h/.local/state/digio-workbench/start.log" 2>/dev/null && return 0; sleep 0.1; done
  fail "workbench-start.sh wrote no exit line: $(cat "$h/.local/state/digio-workbench/start.log" 2>/dev/null)"
}
h="$TEST_DIR/cmd-ok"; cmd_start "$h" 0
[ "$(tail -n 1 "$h/.local/state/digio-workbench/start.log")" = "start: exit 0" ] || fail "workbench-start.sh did not log a clean start"
grep -Fxq "create $h/.digio/node-auth-token.sh" "$h/order" || fail "workbench-start.sh did not set BASH_ENV as the dev container does: $(cat "$h/order")"
grep -Fxq "command 1" "$h/order" || fail "workbench-start.sh did not exec its command with WORKBENCH set: $(cat "$h/order")"
[ "$(grep -v '^command' "$h/order" | cut -d' ' -f1 | tr '\n' ' ')" = "create start " ] || fail "workbench-start.sh did not run post-create.sh, then post-start.sh: $(cat "$h/order")"
: > "$h/order"; : > "$CALLS"; cmd_start "$h"
grep -Fxq "git -C $h/.digio/github pull -q --ff-only" "$CALLS" || fail "workbench-start.sh did not pull the start-up scripts at the next start: $(cat "$CALLS")"
[ "$(grep -v '^command' "$h/order")" = start ] || fail "workbench-start.sh reran post-create.sh at the next start; a dev container runs it once: $(cat "$h/order")"
h="$TEST_DIR/cmd-create-fails"; cmd_start "$h" 1
[ "$(tail -n 1 "$h/.local/state/digio-workbench/start.log")" = "start: exit 1" ] || fail "workbench-start.sh hid a failed post-create.sh"
! grep -qx start "$h/order" || fail "workbench-start.sh ran post-start.sh after post-create.sh failed; a dev container does not"
: > "$h/order"; cmd_start "$h"
grep -q '^create' "$h/order" || fail "workbench-start.sh did not retry a failed post-create.sh at the next start"
: > "$CALLS"; h="$TEST_DIR/cmd-fresh"; mkdir -p "$h"
cmd_start "$h"
grep -Fxq "git clone -q https://github.com/digio-nz/.github.git $h/.digio/github" "$CALLS" || fail "workbench-start.sh did not clone digio-nz/.github into a fresh home: $(cat "$CALLS")"
grep -q '^start: exit [1-9]' "$h/.local/state/digio-workbench/start.log" || fail "workbench-start.sh hid a start-up with no start-up scripts"
grep -Fxq "command 1" "$h/order" || fail "workbench-start.sh did not start its command when the start-up failed"
# With no command, it starts T3, and T3 makes no project of the folder that it starts in.
h="$TEST_DIR/cmd-t3"; mkdir -p "$h/bin"
printf '#!/usr/bin/env bash\necho "t3 $*" >> "$HOME/order"\n' > "$h/bin/t3"; chmod +x "$h/bin/t3"
HOME="$h" PATH="$h/bin:$PATH" bash "$DIR/workbench-start.sh" || fail "workbench-start.sh did not start T3"
grep -Fxq "t3 --no-browser --host 0.0.0.0 --port 3773 --auto-bootstrap-project-from-cwd=false" "$h/order" \
  || fail "workbench-start.sh started T3 with a project for its folder: $(cat "$h/order")"
for _ in $(seq 50); do grep -q '^start: exit' "$h/.local/state/digio-workbench/start.log" 2>/dev/null && break; sleep 0.1; done
# With a service account, a failed test run of op is retried; after 3 failures the start goes on and leaves the FAIL line.
secret_line='echo "secret ${FIXTURE_SECRET:-none}" >> "$HOME/order"'
op_start() { # <home> <failed test runs> [command]: run workbench-start.sh on a home that cmd_start has set up; waits for its log
  local h="$1" log="$1/.local/state/digio-workbench/start.log"
  mkdir -p "$h/.config/digio"; echo fixture-token > "$h/.config/digio/op-workbench"
  printf 'FIXTURE_SECRET=op://workbench/fixture/credential\n' > "$h/refs.env"
  : > "$h/order"; rm -f "$h/op-runs" "$h/op-runs.real" "$log"
  OP_RUN_FAILS="$2" OP_RUN_COUNT="$h/op-runs" WORKBENCH_OP_ENV="$h/refs.env" WORKBENCH_OP_RETRY_PAUSE=0 HOME="$h" \
    bash "$DIR/workbench-start.sh" sh -c "${3:-$secret_line}" || return
  for _ in $(seq 50); do grep -q '^start: exit' "$log" 2>/dev/null && return 0; sleep 0.1; done
  fail "workbench-start.sh wrote no exit line with a service account: $(cat "$log" 2>/dev/null)"
}
h="$TEST_DIR/cmd-op"; cmd_start "$h" 0
op_start "$h" 1
[ "$(grep "^secret" "$h/order")" = "secret loaded" ] && [ "$(cat "$h/op-runs")" = 2 ] && [ ! -e "$h/.local/state/digio-workbench/op-env.fail" ] \
  || fail "workbench-start.sh did not load the values after one failed op run: order $(cat "$h/order"), runs $(cat "$h/op-runs")"
op_start "$h" 3
[ "$(grep "^secret" "$h/order")" = "secret none" ] && [ "$(cat "$h/op-runs")" = 3 ] || fail "workbench-start.sh did not try op 3 times, then start: order $(cat "$h/order"), runs $(cat "$h/op-runs")"
grep -Fq "FAIL: workbench: op did not read each reference of $h/refs.env in 3 attempts of 45 seconds each, so T3 and the start scripts have no credential: op: cannot reach 1Password (attempt 3)" \
  "$h/.local/state/digio-workbench/op-env.fail" || fail "workbench-start.sh did not leave the FAIL line after 3 failed op runs: $(cat "$h/.local/state/digio-workbench/op-env.fail" 2>/dev/null)"
# A real op run that fails after its test passed is one failed attempt, and T3 starts in each case.
OP_REAL_FAILS=1 op_start "$h" 0 || fail "workbench-start.sh ended with a failed real op run: exit $?"
[ "$(grep "^secret" "$h/order")" = "secret loaded" ] && [ "$(cat "$h/op-runs.real")" = 2 ] && [ ! -e "$h/.local/state/digio-workbench/op-env.fail" ] \
  || fail "workbench-start.sh did not try again after a failed real op run: order $(cat "$h/order")"
OP_REAL_FAILS=9 op_start "$h" 0 || fail "workbench-start.sh ended with a failed real op run"
[ "$(grep "^secret" "$h/order")" = "secret none" ] || fail "workbench-start.sh did not start its command with no values after 3 failed real op runs: order $(cat "$h/order")"
grep -Fq "have no credential: op run passed its test, then exited 6 before it started the command" "$h/.local/state/digio-workbench/op-env.fail" \
  || fail "workbench-start.sh did not leave the FAIL line after failed real op runs: $(cat "$h/.local/state/digio-workbench/op-env.fail" 2>/dev/null)"
mkdir -p "$TEST_DIR/op-fail-home"; cp -R "$h/.local" "$TEST_DIR/op-fail-home/.local"; mkdir -p "$TEST_DIR/op-fail-home/.digio/michelin/.git"
if HOME="$TEST_DIR/op-fail-home" bash "$TEST_DIR/devcontainer/post-start.sh" > "$TEST_DIR/out" 2>&1; then fail "post-start exited 0 with an op-env.fail line"; fi
grep -q '^FAIL: workbench: op did not read' "$TEST_DIR/out" || fail "post-start did not report the op-env.fail line: $(cat "$TEST_DIR/out")"
# The exit code of the command comes back, and a command that failed does not start again with no values.
code=0; op_start "$h" 0 "$secret_line; exit 7" || code=$?
[ "$code" = 7 ] && [ "$(grep -c "^secret" "$h/order")" = 1 ] || fail "workbench-start.sh did not end with its command: exit $code, order $(cat "$h/order")"
# A stop signal to the script reaches the command, and the input of the script is the input of the command.
rm -f "$h/op-runs" "$h/op-runs.real"
for signal in TERM INT; do
  : > "$h/order"
  # Python starts the script, because a background command of this shell ignores INT.
  code=0; OP_RUN_COUNT="$h/op-runs" WORKBENCH_OP_ENV="$h/refs.env" HOME="$h" timeout 20 python3 - "$DIR/workbench-start.sh" "$h/order" "$signal" <<'PY' || code=$?
import os, signal, subprocess, sys, time
script, order, name = sys.argv[1:]
command = 'trap "sleep 0.3; echo got-%s >> \\"$HOME/order\\"; exit 9" %s; read -r l; echo "input $l" >> "$HOME/order"; while :; do sleep 0.1; done' % (name, name)
child = subprocess.Popen(["bash", script, "sh", "-c", command], stdin=subprocess.PIPE)
child.stdin.write(b"typed\n"); child.stdin.flush()
while "input typed" not in open(order).read(): time.sleep(0.05)
child.send_signal(getattr(signal, "SIG" + name))
sys.exit(child.wait())
PY
  [ "$code" = 9 ] && grep -Fxq "got-$signal" "$h/order" || fail "a $signal signal did not reach the command: exit $code, order $(cat "$h/order")"
done
grep -Fxq 'CMD ["/usr/local/bin/workbench-start.sh"]' "$DIR/../assets/image/Dockerfile" || fail "the image CMD is not workbench-start.sh"
grep -Fq '"BASH_ENV": "/home/vscode/.digio/node-auth-token.sh"' "$DIR/../../.devcontainer/devcontainer.json" \
  || fail "devcontainer.json BASH_ENV no longer matches workbench-start.sh"

echo "workbench start self-test passed: the image CMD runs the dev container start-up, then T3, retries the 1Password load 3 times, the start scripts check the git hooks, post-start sets the hidden-email git identity and guards the content checkouts and token helper, post-create writes the session-export store from 1Password or warns, a rebuild keeps ~/devs and the logins, post-start links ~/devs to the workspace devs folder, keeps Codespace logins on the kept disk, routes Codespace git over HTTPS, links the factory skills, leaves the HumanLayer daemon stopped and fails loudly"
