#!/bin/sh
# secret-guard.sh [<remote> <url>] < <pre-push ref list>
#
# Refuses a push that adds a credential-shaped secret, in the pushed tree or
# in any commit the push sends, even one that a later commit deletes. The rule
# is the global brief's: never commit a secret value. Discipline feeds it
# a pre-push ref list for each commit in the range.
# secret-guard-selftest.sh beside it pins it.
#
# Flags only credential-shaped values: a Neon role password (npg_ and 8+
# alphanumerics), a URI whose password is 10+ alphanumerics, or a GitHub,
# Anthropic, OpenAI, 1Password, Slack or AWS credential in the form that its
# issuer gives it. The fleet's placeholders (password, pw, <password>,
# sk-ant-..., ghp_xxx, ...) do not match.
#
# The refusal names the file, the line and the type, and the commit for a line
# of the history. It prints no character of the line, because a CI log keeps
# what it prints and a second credential can stand beside the match.
#
# tr maps NUL bytes to spaces so awk cannot drop a credential after a NUL.
# One awk pass then extracts the added hunk lines and where each one is; one
# grep -a matches the pattern, and one for each type names the matches. Exits 1
# on a hit, 2 when a command on the scan path fails, 0 otherwise.
#
# Deliberate exception: git push --no-verify

# Byte tools must not decode the diff as text. BSD tr under UTF-8 rejects a
# byte such as 0xff ("Illegal byte sequence") and a harmless binary push
# then fails closed. C locale makes tr, awk and grep read bytes.
LC_ALL=C
export LC_ALL

empty_tree=$(git hash-object -t tree /dev/null) || {
  echo "BLOCKED: secret guard could not hash the empty tree." >&2
  exit 2
}
neon='npg_[A-Za-z0-9]{8,}'
uri='://[A-Za-z0-9._%+-]+:[A-Za-z0-9]{10,}@'
github='(gh[pousr]_[A-Za-z0-9_]{36,}|github_pat_[A-Za-z0-9_]{36,})'
anthropic='sk-ant-[a-z]+[0-9]{2}-[A-Za-z0-9_-]{20,}'
# A known prefix needs a capital letter, which a name such as sk-admin-panel
# lacks. Any other form holds T3BlbkFJ, the base64 of OpenAI, or is exactly 48
# characters, which a hash after sk- is not.
openai='(sk-(proj|svcacct|admin)-[a-z0-9_-]*[A-Z][A-Za-z0-9_-]{31,}|sk-[A-Za-z0-9_-]*T3BlbkFJ[A-Za-z0-9_-]+|sk-[A-Za-z0-9]{48}([^A-Za-z0-9]|$))'
# The body can be base64 with + and /, which a URL writes as %2B and JSON as \/.
op_service='ops_eyJ[A-Za-z0-9_+/.%\\-]{40,}'
slack='(xox[abceoprs]|xapp)-[0-9][A-Za-z0-9-]{20,}'
aws='A[KS]IA[0-9A-Z]{16}([^A-Za-z0-9]|$)'
# A Connect token is a JWT with no prefix of its own, so its variable names it.
jwt='eyJ[A-Za-z0-9_-]{10,}[.][A-Za-z0-9_-]{10,}[.][A-Za-z0-9_-]{10,}'
op_connect="(OP_CONNECT_TOKEN|op_connect_token)([^A-Za-z0-9]+value)?[^A-Za-z0-9]+$jwt"
# A letter or a digit before an issued credential makes its prefix a part of a
# word, such as task-. The letter of an escaped \n, \r or \t does not.
start='(^|[^A-Za-z0-9]|\\[nrt])'
issued="$github|$anthropic|$openai|$op_service|$slack|$aws"
pattern="$neon|$uri|$start($issued)|$op_connect"
# A file name or a ref name is hidden wherever a credential starts in it. Git
# writes a byte of a file name as an escape that ends in a letter or a digit.
# In a name, a key can also stand directly before a letter or a digit.
key_name='sk-(proj|svcacct|admin)-[A-Za-z0-9_-]{32,}|sk-[A-Za-z0-9]{48}|A[KS]IA[0-9A-Z]{16}'
name_pattern="$neon|$uri|$issued|$key_name|$jwt"
rule='Never commit a secret value.'

work=$(mktemp -d) || {
  echo "BLOCKED: secret guard could not create a temporary folder." >&2
  exit 2
}
trap 'rm -rf "$work"' EXIT
# awk reads a relative path that holds = as an assignment, and not as a file.
case "$work" in /*) ;; *) work="$PWD/$work" ;; esac
diff_file="$work/diff"
text_file="$work/text"
added_file="$work/added"
where_file="$work/where"
hits_file="$work/hits"
type_file="$work/type"
report_file="$work/report"

# name_hits <type> <pattern>: adds "<file>:<line>: <type>" to the report for each hit of the pattern.
name_hits() {
  gs=2
  { grep -a -E "$2" "$hits_file"; gs=$?; } > "$type_file"
  case $gs in 0) ;; 1) return 0 ;; *) return 1 ;; esac
  # A hit is "<number>:<line>", and line <number> of where_file says where it is.
  awk -v type="$1" '
    NR == FNR { sub(/:.*/, ""); hit[$0 + 0] = 1; next }
    FNR in hit { print $0 ": " type }
  ' "$type_file" "$where_file" >> "$report_file"
}

# is_zero <sha>: git's all-zero sha, in either object format.
is_zero() { case "$1" in *[!0]*) return 1 ;; esac; }

# These change how git reads the paths that the scan gives it.
unset GIT_LITERAL_PATHSPECS GIT_GLOB_PATHSPECS GIT_NOGLOB_PATHSPECS GIT_ICASE_PATHSPECS

status=0
# The || keeps a final ref line that lacks its newline.
while read -r _local_ref local_sha remote_ref remote_sha || [ -n "$local_sha" ]; do
  [ -n "$local_sha" ] || continue
  is_zero "$local_sha" && continue # deleting a ref, nothing to scan
  remote_ref=$(printf '%s\n' "$remote_ref" | sed -E "\\!$name_pattern!s!.*!<redacted ref name>!") || {
    echo "BLOCKED: secret guard could not read a ref name." >&2
    status=2
    continue
  }

  # A new ref, or one whose remote tip this clone has never fetched (a force
  # push over unseen work), scans everything being introduced: the whole tree,
  # and each commit that no remote-tracking ref already has; every reachable
  # commit when the clone has no remote-tracking ref.
  if is_zero "$remote_sha" || ! git cat-file -e "$remote_sha^{commit}" 2>/dev/null; then
    base="$empty_tree"
    remotes=$(git for-each-ref --count=1 refs/remotes) || {
      echo "BLOCKED: secret guard could not list remote-tracking refs for $remote_ref." >&2
      status=2
      continue
    }
    if [ -n "$remotes" ]; then set -- --not --remotes; else set --; fi
  else
    base="$remote_sha"
    set -- --not "$remote_sha"
  fi

  # Plain text whatever the user's or repo's diff config: colour, an external
  # diff, a textconv or a -diff attribute would otherwise hide added lines.
  if ! git -c diff.relative=false diff --no-color --no-ext-diff --no-textconv --text \
    --src-prefix=a/ --dst-prefix=b/ "$base" "$local_sha" -- ':(top)' ':(top,exclude).githooks/**' > "$diff_file"; then
    echo "BLOCKED: secret guard could not diff $base..$local_sha for $remote_ref." >&2
    status=2
    continue
  fi
  # The tree diff misses a credential that a later commit deletes; the push
  # still sends the commit that adds it. Scan each commit the push introduces,
  # merges as a combined diff. --full-history keeps a merged side branch whose
  # net change is nothing, which a path-limited log would simplify away.
  if ! git -c diff.relative=false -c log.showRoot=true log --full-history --no-color --no-ext-diff \
    --no-textconv --text --src-prefix=a/ --dst-prefix=b/ -p --cc --format='commit %H' \
    "$local_sha" "$@" -- ':(top)' ':(top,exclude).githooks/**' >> "$diff_file"; then
    echo "BLOCKED: secret guard could not read the commits in $local_sha for $remote_ref." >&2
    status=2
    continue
  fi

  # One True Awk stores a record as a C string and prints only the bytes
  # before the first NUL. Map NULs to spaces first so a credential after a
  # NUL on the same added line still reaches grep. A space keeps the line
  # and separates the prefix from the credential.
  if ! tr '\000' ' ' < "$diff_file" > "$text_file"; then
    echo "BLOCKED: secret guard could not translate the diff for $remote_ref." >&2
    status=2
    continue
  fi
  # diff --git / diff --cc starts a file header. Skip until the first @@ hunk
  # line. Inside a hunk, every line that starts with + is added content, so
  # +++ or ++ inside a hunk is never a header. A combined diff has one more @
  # and one column for each parent; a - in any column is not in the new file.
  # GNU grep would treat NUL bytes as binary; awk copies the added lines and
  # grep -a matches the pattern.
  if ! where="$where_file" awk '
    BEGIN { where = ENVIRON["where"]; printf "" > where }
    /^commit / { commit = " in commit " $2; in_hunk = 0; next }
    /^diff / { in_hunk = 0; next }
    /^@@/ {
      in_hunk = 1
      match($0, /^@+/); parents = RLENGTH - 1
      match($0, /[+][0-9]+/); number = substr($0, RSTART + 1, RLENGTH - 1) + 0
      next
    }
    !in_hunk && /^[+][+][+] / {
      file = substr($0, 5)
      sub(/\t$/, "", file)
      if (!sub(/^"b\//, "\"", file)) sub(/^b\//, "", file)
    }
    !in_hunk || /^\\/ { next }
    /^[+]/ { print; print file ":" number commit > where }
    substr($0, 1, parents) !~ /-/ { number++ }
  ' "$text_file" > "$added_file"; then
    echo "BLOCKED: secret guard could not scan $remote_ref." >&2
    status=2
    continue
  fi
  if ! cat "$added_file" >/dev/null; then
    echo "BLOCKED: secret guard could not read the added lines for $remote_ref." >&2
    status=2
    continue
  fi
  # If the shell cannot create the file, grep does not run and gs stays 2.
  gs=2
  { grep -a -n -E "$pattern" "$added_file"; gs=$?; } > "$hits_file"
  if [ "$gs" -eq 1 ]; then
    continue
  fi
  if [ "$gs" -ne 0 ]; then
    echo "BLOCKED: secret guard could not scan $remote_ref." >&2
    status=2
    continue
  fi

  if ! { true > "$report_file" &&
    name_hits 'Neon password' "$neon" &&
    name_hits 'password in a URI' "$uri" &&
    name_hits 'GitHub token' "$start($github)" &&
    name_hits 'Anthropic key' "$start($anthropic)" &&
    name_hits 'OpenAI key' "$start($openai)" &&
    name_hits '1Password service account token' "$start($op_service)" &&
    name_hits '1Password Connect token' "$op_connect" &&
    name_hits 'Slack token' "$start($slack)" &&
    name_hits 'AWS access key ID' "$start($aws)" &&
    [ -s "$report_file" ]; }; then
    echo "BLOCKED: secret guard found a credential in $remote_ref and could not name its line." >&2
    status=2
    continue
  fi

  echo >&2
  echo "BLOCKED: push to $remote_ref adds a line that looks like a real credential:" >&2
  # A file name can hold a credential too, or a command of the Actions runner:
  # the runner reads :: at the start of a line and ##[ at any place in it.
  if ! sed -E -e "\\!$name_pattern!s!^.*(:[0-9]+( in commit [0-9a-f]+)?: [^:]*)\$!<redacted file name>\\1!" \
    -e 's/##\[/## [/g' -e 's/^/  - /' "$report_file" >&2; then
    echo "BLOCKED: secret guard could not print the matches for $remote_ref." >&2
    status=2
    continue
  fi
  echo >&2
  echo "House rule (digio-michelin briefs/AGENTS.md):" >&2
  echo "  $rule" >&2
  echo >&2
  echo "If this is a false positive: git push --no-verify" >&2
  echo >&2
  [ "$status" -ne 0 ] || status=1
done

exit "$status"
