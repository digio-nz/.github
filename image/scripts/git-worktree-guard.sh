#!/bin/sh
# The git of a place that shares its repositories: the workbench and its host. Each has worktrees whose folders the other
# cannot see. The real `git worktree prune` deletes the records of those, and their threads lose their repository.
# T3 Code prunes when it recreates a workspace, so a refusal would break it. This deletes only the dead records below the
# home and the shared folder, and names each record that it keeps. Every other command goes to the real git.
# The image has it at /usr/local/sbin/git, which is before the real git on each PATH. features/workbench.nix of
# digio-nz/digio-machines builds it for the host, with its own values in the two lines below.
# Exit 1: an option of prune that this does not know, or a record that it could not delete.
set -u
real=/usr/local/bin/git
shared=/workspaces

# The options before the command, which is the first word that is not an option or the value of one.
globals=0 value=0 command='' verb=''
for arg; do
  if [ "$value" = 1 ]; then value=0; else
    case "$arg" in
      -C | -c | --git-dir | --work-tree | --namespace | --config-env | --attr-source | --super-prefix) value=1 ;;
      -*) ;;
      *) break ;;
    esac
  fi
  globals=$((globals + 1))
done
[ "$#" -ge $((globals + 2)) ] || exec "$real" "$@"
eval "command=\${$((globals + 1))} verb=\${$((globals + 2))}"
[ "$command $verb" = "worktree prune" ] || exec "$real" "$@"

# Leaves only the options before the command in "$@".
position=0 dry='' unknown=''
for arg; do
  position=$((position + 1))
  shift
  if [ "$position" -le "$globals" ]; then set -- "$@" "$arg"; continue; fi
  [ "$position" -gt $((globals + 2)) ] || continue
  case "$arg" in
    -n | --dry-run) dry=1 ;;
    -v | --verbose) ;;
    *) unknown="${unknown:-$arg}" ;;
  esac
done
if [ -n "$unknown" ]; then
  echo "git worktree prune: this git takes only --dry-run and --verbose, not '$unknown'" >&2
  exit 1
fi

list="$("$real" "$@" worktree list --porcelain)" || exit
status=0 path=''
while IFS= read -r line; do
  case "$line" in
    "worktree "*) path="${line#worktree }"; continue ;;
    prunable*) ;;
    *) continue ;;
  esac
  case "$path" in
    "${HOME:?}"/* | "$shared"/*)
      if [ -n "$dry" ]; then echo "git worktree prune: would delete the record of $path" >&2; continue; fi
      # Another prune can delete the record first, so a failure counts only while git lists the path.
      error="$("$real" "$@" worktree remove --force "$path" 2>&1 </dev/null)" && continue
      "$real" "$@" worktree list --porcelain | grep -Fqx "worktree $path" || continue
      echo "git worktree prune: $error" >&2
      status=1
      ;;
    *)
      echo "git worktree prune: kept the record of $path. Its folder is not visible here, and the workbench or its host can use it. If you made it here, run: git worktree remove '$path'" >&2
      ;;
  esac
done <<EOF
$list
EOF
exit "$status"
