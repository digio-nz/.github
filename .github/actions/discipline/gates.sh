#!/usr/bin/env bash
# gates.sh — Discipline gates for digio-nz/.github .github/actions/discipline/.
# Each composite action runs one verb. Product repos call the workflow at @main.
#
# A gate lives in a script rather than in workflow YAML because inline YAML
# cannot be run or tested anywhere but a live PR, and a gate only counts as
# executable when it is anchored to something that RUNS.
# `.github/actions/discipline/gates-selftest.sh` proves EVERY gate below in
# BOTH directions, and `.github/workflows/discipline.yml` runs that selftest
# before the gates judge anything: a gate that has stopped detecting its own
# violations then fails loudly instead of passing every PR silently. A gate
# added here is not proven by this sentence until it has cases there.
#
# Nothing in this file names a repo, a directory or a convention that is one
# repo's.
#
#   append-only <base> <head> [pr-body-file]
#     A diff does not rewrite an applied drizzle migration: an existing
#     `drizzle/*.sql` or `drizzle/meta/*_snapshot.json` is never modified,
#     deleted or renamed, and `drizzle/meta/_journal.json` may only gain
#     entries at the end (every base entry unchanged, same order). The same
#     holds for a `drizzle/` tree below the root (digio-invoices keeps one at
#     `lib/finance-schema/drizzle/`). A renumbered or reissued migration once
#     left a database ledger the tree no longer matched. New migrations,
#     snapshots and entries stay legal; a repo with no `drizzle/` is unaffected.
#     A SQL file in another subfolder, such as `drizzle/pending/`, is no
#     migration, because the migrator never runs it.
#     A folder of migrations may move unchanged, as a whole, to another
#     `drizzle/` folder: each record keeps its path inside the folder. A move
#     of part of the folder fails and names each record that stays behind,
#     because drizzle reads one folder.
#
#     The waiver: a PR body line `append-only: licensed — <reason>` (a plain
#     hyphen works too; the rule is the reason, not the typography) permits
#     the change for that one PR, deletions included, so a genuine one-off
#     repair stays possible with a stated reason. The reason names WHO
#     licensed it.
#
#   pr-sections <body-file>
#     The PR body has text under `## Why` and `## Decisions`. Template comments do not count.
#   pr-title <title>
#     The PR title matches the conventional-commit shape the fleet's merged
#     history uses (`type(scope): description` or `type: description`,
#     lowercase type, non-empty description). An issue prefix, such as
#     `DIG-123` or `#<n>`, is refused. SHAPE only, never an enumerated type vocabulary a legitimate
#     new type (`revert`, `style`, ...) could fall outside of.
#
#   no-hand-version <base> <head>
#     The diff changes no `"version"` in a package.json and no CHANGELOG.md.
#     A package.json that is new in the diff may add one `"version": "0.0.0"`
#     line, because `release.sh check` requires that committed version.
#
#   migrations <base> <head>
#     Each new drizzle migration has a 14-digit timestamp prefix, and the diff
#     changes no migration that is on the base. A migration moved unchanged,
#     with the same file name, into another drizzle/ folder is not new.
#
#   no-secret <base> <head>
#     no-secret/secret-guard.sh passes on each commit in the range.
#
#   actionlint [dir]
#     actionlint passes on each workflow file in the dir, .github/workflows by
#     default. With no actionlint on PATH, it runs actionlint-install first.
#
#   actionlint-install <dir>
#     Installs the latest actionlint release into the dir and checks it
#     against the release's checksums file. When the latest tag cannot be
#     read, it exits 3. A checksum mismatch exits 3.
#
# Exit: 0 pass · 1 violation · 3 could not determine (always failing, never a
# silent pass — an unreadable diff is the case where skipping is dangerous).
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"

die3() { echo "::error::$*" >&2; exit 3; }

# In a case pattern, * also matches a /. The migrator runs no file in a subfolder.
directly_in_drizzle() {
  local path="/$1"
  case "${path##*/drizzle/}" in */*) return 1 ;; esac
}

cmd="${1:-}"; shift || true

case "$cmd" in
  append-only)
    BASE="${1:-}"; HEAD="${2:-}"; BODY="${3:-}"
    if [ -n "$BASE" ] && [ -n "$HEAD" ]; then
      :
    else
      die3 "usage: discipline-gates.sh append-only <base> <head> [pr-body-file]"
    fi

    # The waiver: a licensed one-PR exception, declared in the PR body with a
    # reason. An em dash OR a plain hyphen.
    licensed=false
    if [ -n "$BODY" ] && [ -f "$BODY" ] \
      && grep -qE '^[[:space:]]*append-only:[[:space:]]*licensed[[:space:]]*[—-][[:space:]]*\S' "$BODY"; then
      licensed=true
    fi
    # 100% so that only an unchanged file pairs as a rename; an edited file
    # shows as a deletion and an addition.
    status="$(git diff --name-status --find-renames=100% "$BASE...$HEAD" 2>/dev/null)" \
      || die3 "could not diff $BASE...$HEAD — failing closed rather than passing"
    merge_base="$(git merge-base "$BASE" "$HEAD" 2>/dev/null)" \
      || die3 "could not find the merge base of $BASE and $HEAD — failing closed rather than passing"

    violations=""
    note() { violations="$violations
  - $1"; }
    refuse() {   # refuse <file> <reason>
      if [ "$licensed" = true ]; then
        echo "::warning::$1 — $2 (under the PR's declared append-only license)"
      else
        note "$1 — $2"
      fi
    }
    rule="an applied migration is never rewritten; add a new migration instead."
    is_record() {
      case "$1" in
        drizzle/*.sql|*/drizzle/*.sql) directly_in_drizzle "$1"; return ;;
        drizzle/meta/*_snapshot.json|*/drizzle/meta/*_snapshot.json) return 0 ;;
        drizzle/meta/_journal.json|*/drizzle/meta/_journal.json) return 0 ;;
      esac
      return 1
    }
    # The folder of a record, up to and including its last drizzle/ segment.
    folder_of() {
      case "$1" in
        */drizzle/*) printf '%s/drizzle/' "${1%/drizzle/*}" ;;
        *) printf 'drizzle/' ;;
      esac
    }

    # One line "<from folder> TAB <to folder> TAB <path in the folder>" for
    # each record that moves unchanged to the same place in another folder.
    tab=$'\t'
    moves=""
    while IFS=$'\t' read -r st f to; do
      [ -n "${f:-}" ] || continue
      case "$st" in
        A*) continue ;;   # ADDING a record is always legal — that is how the log grows
      esac
      is_record "$f" || continue

      case "$st" in
        R*)
          from="$(folder_of "$f")"
          dest="$(folder_of "$to")"
          if is_record "$to" && [ "${f#"$from"}" = "${to#"$dest"}" ]; then
            moves="$moves$from$tab$dest$tab${f#"$from"}
"
            continue
          fi
          refuse "$f" "moved to $to, under a new name or out of a drizzle/ folder: $rule"
          continue
          ;;
        D*)
          refuse "$f" "deleted, or moved with an edit: $rule"
          continue
          ;;
      esac

      case "$f" in
        # The journal may only grow: every entry at the base must be unchanged
        # at the head, in the same order. `-e` so a false comparison, a jq
        # error and unreadable JSON all read as a violation rather than a pass.
        */_journal.json)
          if ! jq -e -n --slurpfile b <(git show "$BASE:$f" 2>/dev/null) \
                        --slurpfile h <(git show "$HEAD:$f" 2>/dev/null) \
               '($b[0].entries) as $x | ($h[0].entries[:($x | length)]) == $x' >/dev/null 2>&1; then
            refuse "$f" "an applied entry was changed, removed or reordered: $rule"
          fi
          ;;
        *) refuse "$f" "edited: $rule" ;;
      esac
    done <<EOF
$status
EOF

    # A folder moves only as a whole: drizzle reads one folder, and a split set
    # leaves a journal that names migrations its folder does not hold.
    while IFS=$'\t' read -r from dest; do
      [ -n "${from:-}" ] || continue
      files="$(git ls-tree -r --name-only "$merge_base" -- "$from" 2>/dev/null)" \
        || die3 "could not list $from at $merge_base — failing closed rather than passing"
      while IFS= read -r b; do
        is_record "$b" && [ "$(folder_of "$b")" = "$from" ] || continue
        grep -qxF "$from$tab$dest$tab${b#"$from"}" <<<"$moves" && continue
        refuse "$b" "does not move to $dest with the rest of its folder; a drizzle/ folder moves only as a whole."
      done <<<"$files"
    done < <(printf '%s' "$moves" | cut -f1,2 | sort -u)

    if [ -z "$violations" ]; then
      echo "append-only: no append-only record was modified. OK."
      exit 0
    fi
    echo "::error::this diff MODIFIES append-only records:$violations" >&2
    exit 1
    ;;

  pr-title)
    TITLE="${1:-}"
    [ -n "$TITLE" ] || die3 "usage: gates.sh pr-title <title>"
    title_re='^[a-z]+(\([a-zA-Z0-9._/-]+\))?!?: .+'
    if [[ "$TITLE" =~ $title_re ]]; then
      echo "pr-title: \"$TITLE\" matches the conventional-commit shape. OK."
      exit 0
    fi
    echo "::error::pr-title: \"$TITLE\" does not match \`type(scope): description\` or \`type: description\` (lowercase type, optional !, space after the colon). An issue prefix, such as DIG-123 or #<n>, is not allowed." >&2
    exit 1
    ;;

  pr-sections)
    BODY_FILE="${1:-}"
    [ -f "$BODY_FILE" ] || die3 "usage: gates.sh pr-sections <body-file>"
    missing="$(python3 - "$BODY_FILE" <<'PY'
import re, sys
body = open(sys.argv[1], encoding="utf-8").read().replace("\r\n", "\n")
body = re.sub(r"<!--.*?-->", "", body, flags=re.S)
parts = re.split(r"(?m)^## +(.+?)[ \t]*$", body)
sections = dict(zip(parts[1::2], parts[2::2]))
print(" ".join(s for s in ("Why", "Decisions") if not sections.get(s, "").strip()))
PY
)" || die3 "pr-sections: could not read $BODY_FILE"
    if [ -z "$missing" ]; then
      echo "pr-sections: Why and Decisions both have text. OK."
      exit 0
    fi
    echo "::error::pr-sections: the PR body needs text under these headings: $missing"
    exit 1
    ;;

  no-hand-version)
    BASE="${1:-}"; HEAD="${2:-}"
    [ -n "$BASE" ] && [ -n "$HEAD" ] || die3 "usage: gates.sh no-hand-version <base> <head>"
    changed="$(git diff --name-only "$BASE...$HEAD" 2>/dev/null)" \
      || die3 "could not diff $BASE...$HEAD — failing closed rather than passing"
    if grep -qx 'CHANGELOG.md' <<<"$changed"; then
      echo "::error::no-hand-version: CHANGELOG.md changed. Version and changelog files are generated." >&2
      exit 1
    fi
    manifests="$(git diff --name-only --diff-filter=d "$BASE...$HEAD" 2>/dev/null)" \
      || die3 "could not list surviving manifests for $BASE...$HEAD"
    added="$(git diff --name-only --no-renames --diff-filter=A "$BASE...$HEAD" 2>/dev/null)" \
      || die3 "could not list added files for $BASE...$HEAD"
    initial_re='^\+[[:space:]]*"version"[[:space:]]*:[[:space:]]*"0\.0\.0"[[:space:]]*,?[[:space:]]*$'
    while IFS= read -r f; do
      [ -n "$f" ] || continue
      case "$f" in
        package.json|*/package.json) ;;
        *) continue ;;
      esac
      diff="$(git diff -U0 "$BASE...$HEAD" -- "$f" 2>/dev/null)" \
        || die3 "could not diff $f in $BASE...$HEAD — failing closed rather than passing"
      initial_allowed=false
      grep -qxF -- "$f" <<<"$added" && initial_allowed=true
      while IFS= read -r line; do
        [[ "$line" =~ ^[+-].*\"version\"[[:space:]]*: ]] || continue
        if [ "$initial_allowed" = true ] && [[ "$line" =~ $initial_re ]]; then
          initial_allowed=false
          continue
        fi
        echo "::error::no-hand-version: $f changes a \"version\" field: ${line}. Version files are generated." >&2
        exit 1
      done <<<"$diff"
    done <<<"$manifests"
    echo "no-hand-version: no hand-edited version or changelog. OK."
    exit 0
    ;;

  migrations)
    BASE="${1:-}"; HEAD="${2:-}"
    [ -n "$BASE" ] && [ -n "$HEAD" ] || die3 "usage: gates.sh migrations <base> <head>"
    # 100% so that only an unchanged file pairs as a rename; an edited one
    # shows as a delete and an add.
    status="$(git diff --name-status --find-renames=100% "$BASE...$HEAD" 2>/dev/null)" \
      || die3 "could not diff $BASE...$HEAD — failing closed rather than passing"
    violations=""
    note() { violations="$violations
  - $1"; }
    is_migration() {
      case "$1" in
        drizzle/*.sql|*/drizzle/*.sql) directly_in_drizzle "$1"; return ;;
      esac
      return 1
    }
    check_new() {
      local ts_re='^[0-9]{14}_'
      if [[ ! "$(basename "$1")" =~ $ts_re ]]; then
        note "$1 — a new migration needs a 14-digit timestamp prefix"
      fi
    }
    while IFS=$'\t' read -r st f to; do
      [ -n "${f:-}" ] || continue
      case "$st" in
        R*)
          if is_migration "$f"; then
            if is_migration "$to" && [ "$(basename "$f")" = "$(basename "$to")" ]; then
              continue
            fi
            note "$f — a migration that is on the base is never renamed or moved out of a drizzle/ folder (to $to)"
          elif is_migration "$to"; then
            check_new "$to"
          fi
          ;;
        A*)
          is_migration "$f" && check_new "$f"
          ;;
        *)
          is_migration "$f" && note "$f — a migration that is on the base is never rewritten"
          ;;
      esac
    done <<EOF
$status
EOF
    if [ -n "$violations" ]; then
      echo "::error::migrations:$violations" >&2
      exit 1
    fi
    echo "migrations: new files use a 14-digit timestamp prefix and no base migration changed. OK."
    exit 0
    ;;

  no-secret)
    BASE="${1:-}"; HEAD="${2:-}"
    [ -n "$BASE" ] && [ -n "$HEAD" ] || die3 "usage: gates.sh no-secret <base> <head>"
    guard="$HERE/no-secret/secret-guard.sh"
    [ -f "$guard" ] || die3 "no secret-guard.sh at $guard"
    commits="$(git rev-list "$BASE..$HEAD" 2>/dev/null)" \
      || die3 "could not list $BASE..$HEAD — failing closed rather than passing"
    while IFS= read -r commit; do
      [ -n "$commit" ] || continue
      parent="$(git rev-parse "${commit}^" 2>/dev/null || true)"
      [ -n "$parent" ] || parent="$(git hash-object -t tree /dev/null)"
      status=0
      out="$(printf 'refs/heads/head %s refs/heads/base %s\n' "$commit" "$parent" | sh "$guard" origin unused 2>&1)" || status=$?
      if [ "$status" -eq 1 ]; then
        echo "::error::no-secret: commit $commit adds a credential-shaped value." >&2
        printf '%s\n' "$out" >&2
        exit 1
      fi
      if [ "$status" -ne 0 ]; then
        echo "::error::no-secret: secret-guard exited $status on commit $commit." >&2
        printf '%s\n' "$out" >&2
        exit 1
      fi
    done <<<"$commits"
    echo "no-secret: no commit in the range adds a credential-shaped value. OK."
    exit 0
    ;;

  actionlint-install)
    DEST="${1:-}"
    [ -n "$DEST" ] || die3 "usage: gates.sh actionlint-install <dir>"
    mkdir -p "$DEST" || die3 "actionlint: cannot make $DEST"
    case "$(uname -s)" in Darwin) os=darwin ;; Linux) os=linux ;; *) die3 "actionlint: no release for $(uname -s)" ;; esac
    case "$(uname -m)" in x86_64|amd64) arch=amd64 ;; aarch64|arm64) arch=arm64 ;; *) die3 "actionlint: no release for $(uname -m)" ;; esac
    token="${GH_TOKEN:-${GITHUB_TOKEN:-}}"
    curl_auth=()
    [ -n "$token" ] && curl_auth=(-H "Authorization: Bearer $token" -H "X-GitHub-Api-Version: 2022-11-28")
    tag="$(curl -fsSL "${curl_auth[@]}" https://api.github.com/repos/rhysd/actionlint/releases/latest 2>/dev/null | sed -n 's/.*"tag_name": *"\([^"]*\)".*/\1/p' | head -n 1)" || true
    [ -n "$tag" ] || die3 "actionlint: cannot read the latest release"
    asset="actionlint_${tag#v}_${os}_${arch}.tar.gz"
    sums="actionlint_${tag#v}_checksums.txt"
    tmp="$(mktemp -d)"
    trap 'rm -rf "$tmp"' EXIT
    if ! curl -fsSL -o "$tmp/$asset" "https://github.com/rhysd/actionlint/releases/download/$tag/$asset" \
      || ! curl -fsSL -o "$tmp/$sums" "https://github.com/rhysd/actionlint/releases/download/$tag/$sums"; then
      die3 "actionlint: cannot download $tag"
    fi
    want="$(awk -v a="$asset" '$2 == a { print $1 }' "$tmp/$sums")"
    if command -v sha256sum >/dev/null 2>&1; then got="$(sha256sum "$tmp/$asset")"; else got="$(shasum -a 256 "$tmp/$asset")"; fi
    got="${got%% *}"
    if [ -z "$want" ] || [ "$want" != "$got" ]; then
      die3 "actionlint: $asset does not match the checksums file of $tag"
    fi
    tar -xzf "$tmp/$asset" -C "$DEST" actionlint || die3 "actionlint: cannot unpack $asset"
    echo "actionlint: installed $tag, checksum verified."
    exit 0
    ;;

  actionlint)
    DIR="${1:-.github/workflows}"
    bin="$(command -v actionlint || true)"
    if [ -z "$bin" ]; then
      cache="${RUNNER_TEMP:-/tmp}/actionlint"
      bash "$HERE/gates.sh" actionlint-install "$cache" || exit
      bin="$cache/actionlint"
    fi
    files=()
    if [ -d "$DIR" ]; then
      while IFS= read -r -d '' file; do
        files+=("$file")
      done < <(find "$DIR" -type f \( -name '*.yml' -o -name '*.yaml' \) -print0)
    fi
    if [ "${#files[@]}" -eq 0 ]; then
      echo "actionlint: no workflow files in $DIR. OK."
      exit 0
    fi
    if ! "$bin" -color=false "${files[@]}"; then
      echo "::error::actionlint: a workflow has a syntax fault." >&2
      exit 1
    fi
    echo "actionlint: workflows parse. OK."
    exit 0
    ;;

  *) die3 "usage: gates.sh [append-only|pr-sections|pr-title|no-hand-version|migrations|no-secret|actionlint|actionlint-install] ..." ;;
esac
