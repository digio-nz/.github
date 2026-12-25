#!/usr/bin/env bash
# Offline proof for pre-push/secret-guard.sh: real pre-push ref lists against
# scratch repositories. Credentials are refused by file, line and type, and never printed,
# placeholders and removals pass, new refs scan from the empty tree, deletions
# are skipped, the cited rule exists, a credential plus a binary file is refused,
# ++ and +++ hunk content is scanned, a NUL before a credential on the same added
# line is refused even when awk truncates at NUL, invalid UTF-8 bytes under a
# UTF-8 locale pass when they hold no credential and still block one, awk, tr,
# the added-line read, grep, and mktemp fail closed, and a guard whose
# pattern matches nothing fails these cases.
#
# Fixture credentials are assembled at run time so this file never matches the
# guard's own pattern; the factory must be able to push itself.
#
# shellcheck disable=SC2030,SC2031 # each run sets LC_ALL only in its own subshell
set -uo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd -P)"
HOOK="$ROOT/hooks/pre-push/secret-guard.sh"
# A user locale is often UTF-8. BSD tr then rejects a byte such as 0xff.
# Every guard run inherits this locale so the tests match that case.
utf8_locale=C.UTF-8
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
passes=0 failures=0
pass() { printf 'ok: %s\n' "$1"; passes=$((passes + 1)); }
fail() { printf 'FAIL: %s\n' "$1" >&2; failures=$((failures + 1)); }

zero=0000000000000000000000000000000000000000
pw='Zx9Qw3Er7Ty1' # twelve alphanumerics
uri="postgres://app:${pw}@host/db"
tok='Ab3dEf7hJk'
npg="npg_${tok}"
placeholder='postgres://user:password@localhost/db'

export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1
repo="$tmp/repo"
git init -q -b main "$repo"
git -C "$repo" config user.email selftest@example.com
git -C "$repo" config user.name selftest
# commit <file> <content>: prints the new commit sha.
commit() {
  printf '%s\n' "$2" > "$repo/$1"
  git -C "$repo" add -A
  git -C "$repo" commit -q -m "set $1"
  git -C "$repo" rev-parse HEAD
}

base=$(commit README.md 'scratch')
with_uri=$(git -C "$repo" checkout -q -b uri "$base" && commit env.txt "DATABASE_URL=$uri")
with_npg=$(git -C "$repo" checkout -q -b npg "$base" && commit env.txt "PGPASSWORD=$npg")
with_placeholder=$(git -C "$repo" checkout -q -b placeholder "$base" && commit env.txt "DATABASE_URL=$placeholder")
removed=$(git -C "$repo" checkout -q -b removed "$with_uri" && commit env.txt 'DATABASE_URL=from-the-secret-manager')
later=$(git -C "$repo" checkout -q -b later "$with_uri" && commit notes.txt 'harmless')
excluded=$(git -C "$repo" checkout -q -b excluded "$base" && mkdir -p "$repo/.githooks" && commit .githooks/pre-push "# $uri")
# A credential added in one commit and deleted in the next: the tip's tree is clean, the pushed history is not.
deleted=$(git -C "$repo" checkout -q -b deleted "$with_uri" && commit env.txt 'DATABASE_URL=from-the-secret-manager')
# The same through a merge: the side branch adds and deletes it, then merges into a clean branch.
git -C "$repo" checkout -q -b side "$deleted" && commit side.txt 'side work' >/dev/null
merged=$(git -C "$repo" checkout -q -b merged "$base" && commit main.txt 'main work' >/dev/null && git -C "$repo" merge -q --no-edit side >/dev/null && git -C "$repo" rev-parse HEAD)
# A side branch that leaves no lasting change: it adds the credential, removes the file, and merges with --no-ff.
# The merge's tree equals its first parent's, so a path-limited log simplifies the side branch away.
git -C "$repo" checkout -q -b vanish "$base"; printf 'DATABASE_URL=%s\n' "$uri" > "$repo/vanish.env"
git -C "$repo" add -A; git -C "$repo" commit -q -m add; git -C "$repo" rm -q vanish.env; git -C "$repo" commit -q -m remove
vanished=$(git -C "$repo" checkout -q -b vanished "$base" && git -C "$repo" merge -q --no-ff --no-edit vanish >/dev/null && git -C "$repo" rev-parse HEAD)
# A credential line and a file with NUL bytes in one push: GNU grep otherwise treats the
# diff as binary, prints only "binary file matches", and the guard exits 0.
git -C "$repo" checkout -q -b with-bin "$base"
printf 'PGPASSWORD=%s\n' "$npg" > "$repo/env.txt"
printf 'a\0b' > "$repo/blob.bin"
git -C "$repo" add -A
git -C "$repo" commit -q -m 'credential and binary'
with_bin=$(git -C "$repo" rev-parse HEAD)
git -C "$repo" checkout -q -b bin-only "$base"
printf 'a\0b' > "$repo/blob.bin"
git -C "$repo" add -A
git -C "$repo" commit -q -m 'binary only'
bin_only=$(git -C "$repo" rev-parse HEAD)
# An added file line that starts with ++ becomes +++ in the diff, which a
# prefix header filter dropped, so a credential on that line escaped the scan.
git -C "$repo" checkout -q -b plusplus "$base"
printf '++PGPASSWORD=%s\n' "$npg" > "$repo/odd.txt"
git -C "$repo" add -A
git -C "$repo" commit -q -m 'plusplus credential'
plusplus=$(git -C "$repo" rev-parse HEAD)
# Two pluses and a space: the hunk line is "+++ PGPASSWORD=", which looks like
# a unified-diff file header if the scan uses prefixes instead of diff structure.
git -C "$repo" checkout -q -b plusplus-space "$base"
printf '++ PGPASSWORD=%s\n' "$npg" > "$repo/odd.txt"
git -C "$repo" add -A
git -C "$repo" commit -q -m 'plusplus space credential'
plusplus_space=$(git -C "$repo" rev-parse HEAD)
# A hunk that holds a +++ content line and a credential on another line.
git -C "$repo" checkout -q -b hunk-triple "$base"
printf 'hello\n++ PGPASSWORD=%s\n+++ b/looks-like-a-header\n' "$npg" > "$repo/odd.txt"
git -C "$repo" add -A
git -C "$repo" commit -q -m 'hunk triple credential'
hunk_triple=$(git -C "$repo" rev-parse HEAD)
# One True Awk prints only the bytes before the first NUL in a record, so a
# credential after a NUL on the same added line would skip the scan.
git -C "$repo" checkout -q -b nul-before "$base"
printf 'prefix\0PGPASSWORD=%s\n' "$npg" > "$repo/fixture.bin"
git -C "$repo" add -A
git -C "$repo" commit -q -m 'nul before credential'
nul_before=$(git -C "$repo" rev-parse HEAD)
# BSD tr under UTF-8 rejects a byte such as 0xff ("Illegal byte sequence").
# A harmless file must pass; a credential beside it must still be refused.
git -C "$repo" checkout -q -b bin-invalid "$base"
printf 'a\377b\0c\n' > "$repo/blob.bin"
git -C "$repo" add -A
git -C "$repo" commit -q -m 'invalid utf8 binary only'
bin_invalid=$(git -C "$repo" rev-parse HEAD)
git -C "$repo" checkout -q -b with-invalid "$base"
printf 'PGPASSWORD=%s\n' "$npg" > "$repo/env.txt"
printf 'a\377b\0c\n' > "$repo/blob.bin"
git -C "$repo" add -A
git -C "$repo" commit -q -m 'credential and invalid utf8 binary'
with_invalid=$(git -C "$repo" rev-parse HEAD)
git -C "$repo" checkout -q main
unknown=0123456789abcdef0123456789abcdef01234567

# run <hook> <ref list>: sets rc and err from the guard run inside the repo.
run() {
  err=$(
    export LC_ALL="$utf8_locale"
    cd "$repo" || exit 1
    printf '%s\n' "$2" | sh "$1" origin git@example.com:o/r.git 2>&1 >/dev/null
  )
  rc=$?
}
line() { printf 'refs/heads/%s %s refs/heads/%s %s\n' "$1" "$2" "$1" "$3"; }

# The cases a guard must refuse, run against the real guard and, at the end,
# against a mutant whose pattern matches nothing. refused <hook> counts misses.
refused() {
  local hook="$1" missed=0
  run "$hook" "$(line uri "$with_uri" "$base")"
  [ "$rc" -eq 1 ] || missed=$((missed + 1))
  run "$hook" "$(line npg "$with_npg" "$base")"
  [ "$rc" -eq 1 ] || missed=$((missed + 1))
  run "$hook" "$(line uri "$later" "$zero")"
  [ "$rc" -eq 1 ] || missed=$((missed + 1))
  run "$hook" "$(line uri "$later" "$unknown")"
  [ "$rc" -eq 1 ] || missed=$((missed + 1))
  run "$hook" "$(line deleted "$deleted" "$base")"
  [ "$rc" -eq 1 ] || missed=$((missed + 1))
  run "$hook" "$(line with-bin "$with_bin" "$base")"
  [ "$rc" -eq 1 ] || missed=$((missed + 1))
  run "$hook" "$(line plusplus "$plusplus" "$base")"
  [ "$rc" -eq 1 ] || missed=$((missed + 1))
  run "$hook" "$(line plusplus-space "$plusplus_space" "$base")"
  [ "$rc" -eq 1 ] || missed=$((missed + 1))
  run "$hook" "$(line hunk-triple "$hunk_triple" "$base")"
  [ "$rc" -eq 1 ] || missed=$((missed + 1))
  run "$hook" "$(line nul-before "$nul_before" "$base")"
  [ "$rc" -eq 1 ] || missed=$((missed + 1))
  run "$hook" "$(line with-invalid "$with_invalid" "$base")"
  [ "$rc" -eq 1 ] || missed=$((missed + 1))
  return "$missed"
}

run "$HOOK" "$(line uri "$with_uri" "$base")"
if [ "$rc" -eq 1 ] && grep -qxF '  - env.txt:1: password in a URI' <<<"$err" && ! grep -qF "$pw" <<<"$err"; then
  pass "a URI with a twelve-character password is refused and the password not printed"
else fail "URI credential: rc=$rc err=[$err]"; fi

run "$HOOK" "$(line npg "$with_npg" "$base")"
if [ "$rc" -eq 1 ] && grep -qxF '  - env.txt:1: Neon password' <<<"$err" && ! grep -qF "$tok" <<<"$err"; then
  pass "an npg_ token is refused and the token not printed"
else fail "npg_ token: rc=$rc err=[$err]"; fi

if grep -qF 'refs/heads/npg' <<<"$err" && grep -qF 'git push --no-verify' <<<"$err"; then
  pass "the refusal names the ref and the --no-verify exception"
else fail "refusal text: err=[$err]"; fi

rule=$(sed -n '/^House rule/{n;s/^  //;p;}' <<<"$err")
if [ -n "$rule" ]; then
  pass "the refusal states the rule"
else fail "the refusal states no rule"; fi

run "$HOOK" "$(line with-bin "$with_bin" "$base")"
if [ "$rc" -eq 1 ] && grep -qxF '  - env.txt:1: Neon password' <<<"$err" && ! grep -qF "$tok" <<<"$err" && ! grep -qi 'binary file' <<<"$err"; then
  pass "a credential plus a binary file in one push is refused and the line named"
else fail "credential plus binary: rc=$rc err=[$err]"; fi

run "$HOOK" "$(line bin-only "$bin_only" "$base")"
if [ "$rc" -eq 0 ] && [ -z "$err" ]; then
  pass "a binary file with no credential passes"
else fail "binary only: rc=$rc err=[$err]"; fi

run "$HOOK" "$(line bin-invalid "$bin_invalid" "$base")"
if [ "$rc" -eq 0 ] && [ -z "$err" ]; then
  pass "a binary file with invalid UTF-8 bytes and no credential passes"
else fail "invalid-byte binary only: rc=$rc err=[$err]"; fi

run "$HOOK" "$(line with-invalid "$with_invalid" "$base")"
if [ "$rc" -eq 1 ] && grep -qxF '  - env.txt:1: Neon password' <<<"$err" && ! grep -qF "$tok" <<<"$err" && ! grep -qi 'binary file' <<<"$err"; then
  pass "a credential plus invalid UTF-8 bytes is refused and the line named"
else fail "credential plus invalid bytes: rc=$rc err=[$err]"; fi

run "$HOOK" "$(line plusplus "$plusplus" "$base")"
if [ "$rc" -eq 1 ] && grep -qxF '  - odd.txt:1: Neon password' <<<"$err" && ! grep -qF "$tok" <<<"$err"; then
  pass "an added line that starts with ++ and a credential is refused and the line named"
else fail "plusplus header bypass: rc=$rc err=[$err]"; fi

run "$HOOK" "$(line plusplus-space "$plusplus_space" "$base")"
if [ "$rc" -eq 1 ] && grep -qxF '  - odd.txt:1: Neon password' <<<"$err" && ! grep -qF "$tok" <<<"$err"; then
  pass "an added line ++ PGPASSWORD= is refused and the line named"
else fail "plusplus space bypass: rc=$rc err=[$err]"; fi

run "$HOOK" "$(line hunk-triple "$hunk_triple" "$base")"
if [ "$rc" -eq 1 ] && grep -qxF '  - odd.txt:2: Neon password' <<<"$err" && ! grep -qF "$tok" <<<"$err"; then
  pass "a +++ content line inside a hunk does not hide a credential"
else fail "hunk triple plus: rc=$rc err=[$err]"; fi

run "$HOOK" "$(line nul-before "$nul_before" "$base")"
if [ "$rc" -eq 1 ] && grep -qxF '  - fixture.bin:1: Neon password' <<<"$err" && ! grep -qF "$tok" <<<"$err"; then
  pass "a NUL immediately before a credential on the same added line is refused"
else fail "nul before credential: rc=$rc err=[$err]"; fi

# A made-up credential of each kind, assembled here, and text that only looks like one.
alnum36='Ab3dEf7hJkLm9pQrSt2vWxYz4BcDe6gHiJk8'
alnum48="${alnum36}Nq5sTu8wXy2z"
hex40='89eae01ac912dc986c28a3f34089ec484a7e4498'
hex64="${hex40}${hex40:0:24}"
x='' # splits each prefix, so this file never matches the guard
upper16='Q3RT7WXZ2BCD5FGH'
lower20='qmzxvkwjhpbtnrdcgyfs'
jwt="${x}eyJ$alnum36.eyJ$alnum36.$alnum36"
aws_secret='wJq7Rt2/K9mNxVb4+Zc8Ld5Fg1Hs6Pk3YtUe0aQo'

# hides <text>: no run of eight characters of the text is in $err.
hides() {
  local i
  for ((i = 0; i + 8 <= ${#1}; i++)); do
    if grep -qF -e "${1:i:8}" <<<"$err"; then return 1; fi
  done
}
# refuses <type> <value> <content>: the guard refuses the content, names the file, each line and the
# type once for the tree and once for the commit, and prints no part of the value.
n=0
refuses() {
  local type="$1" value="$2" content="$3" sha i count want=''
  n=$((n + 1))
  sha=$(git -C "$repo" checkout -q -b "issued-$n" "$base" && commit env.txt "$content")
  count=$(grep -c '' <<<"$content")
  for ((i = 1; i <= count; i++)); do
    want+="  - env.txt:$i: $type"$'\n'"  - env.txt:$i in commit $sha: $type"$'\n'
  done
  run "$HOOK" "$(line "issued-$n" "$sha" "$base")"
  [ "$rc" -eq 1 ] && [ "$(grep '^  - env' <<<"$err" | sort)" = "$(printf '%s' "$want" | sort)" ] && hides "$value"
}

while IFS='|' read -r type value; do
  # After a name, inside JSON quotes, twice on one line, and after each escape of a JSON string.
  if refuses "$type" "$value" "TOKEN=$value
{\"token\":\"$value\"}
$value,$value
{\"env\":\"A=1\\n$value\"}
{\"env\":\"A=1\\r$value\"}
{\"env\":\"A=1\\t$value\"}"; then
    pass "$type (${value:0:6}) is refused in each place, named and not printed"
  else fail "$type (${value:0:6}): rc=$rc"; fi
done <<EOF
Neon password|npg_$alnum36
password in a URI|postgres://app:$alnum36@host/db
GitHub token|gh${x}p_$alnum36
GitHub token|gh${x}o_$alnum36
GitHub token|gh${x}u_$alnum36
GitHub token|gh${x}s_$alnum36
GitHub token|gh${x}r_$alnum36
GitHub token|github_${x}pat_11ABCDEFG0${alnum36}_$alnum36
Anthropic key|sk-${x}ant-api03-$alnum36-$alnum36
Anthropic key|sk-${x}ant-oat01-${alnum36}_$alnum36
OpenAI key|sk-${x}proj-$alnum36-$alnum36
OpenAI key|sk-${x}svcacct-$alnum36-$alnum36
OpenAI key|sk-${x}admin-$alnum36-$alnum36
OpenAI key|sk-$x$alnum48
OpenAI key|sk-${x}proj-${alnum36:0:20}T3Blbk${x}FJ${alnum36:0:20}
OpenAI key|sk-${x}None-${alnum36:0:20}T3Blbk${x}FJ${alnum36:0:20}
OpenAI key|sk-${x}service-${alnum36}_-T3Blbk${x}FJ$alnum36
OpenAI key|sk-${x}service-${alnum36:0:20}T3Blbk${x}FJ${alnum36:0:19}
OpenAI key|sk-${x}proj-${lower20}T3Blbk${x}FJ${alnum36:0:19}
OpenAI key|sk-${x}proj-${lower20}T3Blbk${x}FJ7
1Password service account token|ops_${x}eyJ$alnum36$alnum36
1Password service account token|ops_${x}eyJAb+3dEf/7hJk.Lm9$alnum36
1Password service account token|ops_${x}eyJAb%2B3dEf%2F7hJk$alnum36%2BTailOfToken9
1Password service account token|ops_${x}eyJAb\\/3dEf7hJk$alnum36\\/TailOfToken9
1Password Connect token|OP_CONNECT_TOKEN=${x}eyJ$alnum36.eyJ$alnum36.$alnum36
Slack token|xox${x}b-123456789012-1234567890123-$alnum36
Slack token|xapp$x-1-A0123456789-1234567890123-$alnum36
AWS access key ID|AK${x}IA$upper16
AWS access key ID|AS${x}IA$upper16
EOF

if refuses '1Password Connect token' "$jwt" "OP_CONNECT_TOKEN: $jwt
export OP_CONNECT_TOKEN=\"$jwt\"
op_connect_token = \"$jwt\"
{\"OP_CONNECT_TOKEN\": \"$jwt\"}
{\"name\":\"OP_CONNECT_TOKEN\",\"value\":\"$jwt\"}"; then
  pass "a 1Password Connect token is refused in YAML, a shell script and JSON"
else fail "1Password Connect token forms: rc=$rc"; fi

if refuses 'AWS access key ID' "$aws_secret" "AK${x}IA$upper16,$aws_secret
{\"AccessKeyId\":\"AK${x}IA$upper16\",\"SecretAccessKey\":\"$aws_secret\"}"; then
  pass "an AWS secret key on the line of its key ID is not printed"
else fail "AWS secret key beside its key ID: rc=$rc"; fi

sha=$(git -C "$repo" checkout -q -b two-types "$base" && commit env.txt "one
two gh${x}p_$alnum36 npg_$alnum36")
run "$HOOK" "$(line two-types "$sha" "$base")"
if [ "$rc" -eq 1 ] && grep -qxF '  - env.txt:2: GitHub token' <<<"$err" && grep -qxF '  - env.txt:2: Neon password' <<<"$err" && hides "$alnum36"; then
  pass "two types on one line are both named"
else fail "two types on one line: rc=$rc"; fi

# The second name holds the letter e with an acute accent, which git writes as \303\251, and the third a
# control character, which git writes as an escape whatever core.quotePath says.
n=0
while IFS='|' read -r what name; do
  name=$(printf '%b' "$name")
  n=$((n + 1))
  sha=$(git -C "$repo" checkout -q -b "named-$n" "$base" && commit "$name" "PGPASSWORD=$npg")
  run "$HOOK" "$(line named "$sha" "$base")"
  if [ "$rc" -eq 1 ] && grep -qxF '  - <redacted file name>:1: Neon password' <<<"$err" && hides "$alnum36" && hides "$upper16" && hides "$lower20"; then
    pass "a credential in the name of a refused file is not printed: $what"
  else fail "credential in a file name, $what: rc=$rc"; fi
done <<EOF
at the start|gh${x}p_$alnum36.txt
after an accent|caf\\0303\\0251gh${x}p_$alnum36.txt
after a control character|a\\0001gh${x}p_$alnum36.txt
after a word|taskgh${x}p_$alnum36.txt
OpenAI, after an accent|\\0303\\0251sk-$x$alnum48.txt
OpenAI, before a word|sk-$x${alnum48}backup.txt
OpenAI, with a capital near the end|sk-${x}proj-${lower20}${lower20}${alnum36:0:10}.txt
AWS key ID, before a word|AK${x}IA${upper16}backup.txt
AWS key ID, before a capital|AS${x}IA${upper16}OLD.txt
a JWT|$jwt.txt
EOF

run "$HOOK" "refs/heads/x $with_npg refs/heads/fix-gh${x}p_$alnum36 $base"
if [ "$rc" -eq 1 ] && grep -qF 'push to <redacted ref name> adds' <<<"$err" && hides "$alnum36"; then
  pass "a credential in a ref name is not printed"
else fail "credential in a ref name: rc=$rc"; fi

# The Actions runner reads a command from :: at the start of a line, and from ##[ at any place in it.
for name in '::error::hello' 'a##[error]hello'; do
  n=$((n + 1))
  sha=$(git -C "$repo" checkout -q -b "named-$n" "$base" && commit "$name" "PGPASSWORD=$npg")
  run "$HOOK" "$(line named "$sha" "$base")"
  if [ "$rc" -eq 1 ] && grep -qF 'hello:1: Neon password' <<<"$err" && ! grep -qE '^[[:space:]]*::|##\[' <<<"$err"; then
    pass "a file name with a workflow command is named and does not print as a command: $name"
  else fail "workflow command in a file name, $name: rc=$rc err=[$err]"; fi
done

# The line number is the one in the new file, past context, removed lines and an earlier hunk.
long=$(git -C "$repo" checkout -q -b long "$base" && commit 'my notes.txt' "$(seq 1 40)")
sha=$(commit 'my notes.txt' "$(seq 1 40 | sed -e 2d -e 5d -e "30s/.*/PGPASSWORD=$npg/")")
run "$HOOK" "$(line long "$sha" "$long")"
if [ "$rc" -eq 1 ] && grep -qxF '  - my notes.txt:28: Neon password' <<<"$err"; then
  pass "the refusal names the line of the new file"
else fail "line number: rc=$rc err=[$err]"; fi

# A merge that adds the credential itself: only the combined diff of the merge commit shows it.
git -C "$repo" checkout -q -b evil-a "$base"; commit both.txt "$(printf 'a\nb\nc')" >/dev/null
git -C "$repo" checkout -q -b evil-b "$base"; commit both.txt "$(printf 'a\nx\nc')" >/dev/null
git -C "$repo" merge -q evil-a >/dev/null 2>&1
evil=$(commit both.txt "$(printf 'a\nb\nx\nPGPASSWORD=%s\nc' "$npg")")
run "$HOOK" "$(line evil "$evil" "$base")"
if [ "$rc" -eq 1 ] && grep -qxF "  - both.txt:4 in commit $evil: Neon password" <<<"$err"; then
  pass "a credential that a merge commit adds is named with its line"
else fail "merge commit: rc=$rc err=[$err]"; fi

ordinary=$(git -C "$repo" checkout -q -b ordinary "$base" && commit notes.txt "GH_TOKEN=\${GH_TOKEN} and gh${x}p_xxxx and github_${x}pat_<token>
ANTHROPIC_API_KEY=sk-${x}ant-... or sk-${x}ant-your-key-goes-here-and-stays-secret
OPENAI_API_KEY=sk-${x}your-openai-key-goes-here-please-replace-me
task-$alnum48 disk-$alnum48 risk-proj-$alnum36 C:\\task-$alnum48
assets/sk-${hex40:0:32}.js assets/sk-$hex40.js assets/sk-$hex64.js {\"file\":\"sk-$hex64\"}
sk-${x}admin-panel-navigation-sidebar-collapsed-state sk-${x}proj-overview-table-of-the-current-month
.sk-loading-spinner-container-with-a-long-class-name { }
ops_report_of_the_week_with_a_long_file_name_and_more_words
OP_CONNECT_TOKEN=\${OP_CONNECT_TOKEN} OP_CONNECT_TOKEN=eyJ... SESSION=$jwt
OP_CONNECT_TOKEN (${jwt%.*})
xox${x}b-your-slack-bot-token-goes-here
op://workbench/GH_TOKEN/credential
MAK${x}IA$upper16 AK${x}IA${upper16}XY
sha512-$alnum36$alnum36== $hex40")
run "$HOOK" "$(line ordinary "$ordinary" "$base")"
if [ "$rc" -eq 0 ] && [ -z "$err" ]; then pass "placeholders, words and hashes that look like an issued credential pass"; else fail "ordinary text: rc=$rc err=[$err]"; fi

run "$HOOK" "$(line placeholder "$with_placeholder" "$base")"
if [ "$rc" -eq 0 ] && [ -z "$err" ]; then pass "a placeholder password passes"; else fail "placeholder: rc=$rc err=[$err]"; fi

run "$HOOK" "$(line uri "$removed" "$with_uri")"
if [ "$rc" -eq 0 ]; then pass "removing a credential line passes"; else fail "removal: rc=$rc err=[$err]"; fi

run "$HOOK" "$(line uri "$later" "$with_uri")"
if [ "$rc" -eq 0 ]; then pass "an existing ref scans only what the push adds"; else fail "incremental: rc=$rc err=[$err]"; fi

run "$HOOK" "$(line uri "$later" "$zero")"
if [ "$rc" -eq 1 ] && grep -qxF '  - env.txt:1: password in a URI' <<<"$err"; then
  pass "a new ref scans from the empty tree and finds a credential in an earlier commit"
else fail "new ref: rc=$rc err=[$err]"; fi

run "$HOOK" "$(line uri "$later" "$unknown")"
if [ "$rc" -eq 1 ]; then pass "an unfetched remote tip scans from the empty tree"; else fail "unknown remote: rc=$rc err=[$err]"; fi

run "$HOOK" "$(line deleted "$deleted" "$base")"
if [ "$rc" -eq 1 ] && grep -qxF "  - env.txt:1 in commit $with_uri: password in a URI" <<<"$err" && ! grep -qF 'env.txt:1:' <<<"$err"; then
  pass "a credential deleted in a later commit is refused: the push still sends the commit that adds it"
else fail "added then deleted: rc=$rc err=[$err]"; fi

run "$HOOK" "$(line merged "$merged" "$base")"
if [ "$rc" -eq 1 ]; then pass "a credential added and deleted on a merged side branch is refused"; else fail "merge history: rc=$rc err=[$err]"; fi

run "$HOOK" "$(line vanished "$vanished" "$base")"
if [ "$rc" -eq 1 ]; then pass "a merged side branch with no lasting change is still scanned"; else fail "vanished merge: rc=$rc err=[$err]"; fi

run "$HOOK" "$(line deleted "$deleted" "$zero")"
if [ "$rc" -eq 1 ]; then pass "a new ref with no remote-tracking refs scans every commit it sends"; else fail "new ref, no remotes, added then deleted: rc=$rc err=[$err]"; fi

run "$HOOK" "$(line deleted "$deleted" "$with_uri")"
if [ "$rc" -eq 0 ]; then pass "a push after the remote already has the credential commit scans only what it adds"; else fail "after remote: rc=$rc err=[$err]"; fi

remote_repo="$tmp/remote-tracking"
git clone -q "$repo" "$remote_repo" 2>/dev/null
git -C "$remote_repo" config user.email selftest@example.com
git -C "$remote_repo" config user.name selftest
git -C "$remote_repo" checkout -q -b fresh origin/deleted
printf 'more\n' > "$remote_repo/more.txt"; git -C "$remote_repo" add -A; git -C "$remote_repo" commit -q -m more
fresh_tip=$(git -C "$remote_repo" rev-parse HEAD)
err=$(cd "$remote_repo" && printf 'refs/heads/fresh %s refs/heads/fresh %s\n' "$fresh_tip" "$zero" | sh "$HOOK" origin "$repo" 2>&1 >/dev/null); rc=$?
if [ "$rc" -eq 0 ]; then pass "a new ref skips commits already on a remote-tracking ref"; else fail "new ref over published history: rc=$rc err=[$err]"; fi
printf 'DATABASE_URL=%s\n' "$uri" > "$remote_repo/x.txt"; git -C "$remote_repo" add -A; git -C "$remote_repo" commit -q -m add
git -C "$remote_repo" rm -q x.txt; git -C "$remote_repo" commit -q -m drop
fresh_tip=$(git -C "$remote_repo" rev-parse HEAD)
err=$(cd "$remote_repo" && printf 'refs/heads/fresh %s refs/heads/fresh %s\n' "$fresh_tip" "$zero" | sh "$HOOK" origin "$repo" 2>&1 >/dev/null); rc=$?
if [ "$rc" -eq 1 ]; then pass "a new ref scans each commit it adds over the remote-tracking refs"; else fail "new ref add then drop: rc=$rc err=[$err]"; fi

run "$HOOK" "$(line uri "$zero" "$with_uri")"
if [ "$rc" -eq 0 ] && [ -z "$err" ]; then pass "a ref deletion is skipped"; else fail "deletion: rc=$rc err=[$err]"; fi

run "$HOOK" "$(line uri "$with_uri" "$base")
$(line placeholder "$with_placeholder" "$base")"
if [ "$rc" -eq 1 ] && grep -qF 'refs/heads/uri' <<<"$err" && ! grep -qF 'refs/heads/placeholder' <<<"$err"; then
  pass "one credential among several refs refuses the push and names its ref"
else fail "multiple refs: rc=$rc err=[$err]"; fi

run "$HOOK" "$(line excluded "$excluded" "$base")"
if [ "$rc" -eq 0 ]; then pass "a repo's own .githooks are not scanned"; else fail "excluded: rc=$rc err=[$err]"; fi

err=$(cd "$repo" && line npg "$with_npg" "$base" | tr -d '\n' | sh "$HOOK" 2>&1 >/dev/null)
rc=$?
if [ "$rc" -eq 1 ]; then pass "a final ref line without its newline is still scanned"; else fail "unterminated line: rc=$rc err=[$err]"; fi

run "$HOOK" "$(line uri "$unknown" "$base")"
if [ "$rc" -eq 2 ] && grep -qF 'could not diff' <<<"$err"; then
  pass "an unreadable diff blocks the push rather than passing it"
else fail "unreadable diff: rc=$rc err=[$err]"; fi

run "$HOOK" "$(line uri "$unknown" "$base")
$(line npg "$with_npg" "$base")"
if [ "$rc" -eq 2 ] && grep -qF 'refs/heads/npg' <<<"$err"; then
  pass "an unreadable diff still exits 2 when a later ref has a hit"
else fail "unreadable then hit: rc=$rc err=[$err]"; fi

# Fail awk, tr, the added-line read, the credential grep, and mktemp on
# PATH. Each wrapper fails only its own command. The hook must exit 2 with
# a diagnostic; a later command must still run if an earlier check is gone.
# trunc-awk keeps the bytes before the first NUL in each record, like One True
# Awk, then runs the real awk. The NUL-before-credential case must still refuse.
real_awk=$(command -v awk)
real_grep=$(command -v grep)
real_python=$(command -v python3)
real_tr=$(command -v tr)
if [ -z "$real_python" ]; then
  echo "FAIL: python3 is required for the truncating awk wrapper" >&2
  exit 2
fi
run_path() {
  # run_path <bindir> [ref-list]
  local refs="${2:-$(line npg "$with_npg" "$base")}"
  err=$(
    export PATH="$1:$PATH" LC_ALL="$utf8_locale"
    cd "$repo" || exit 1
    printf '%s\n' "$refs" | sh "$HOOK" origin git@example.com:o/r.git 2>&1 >/dev/null
  )
  rc=$?
}
mkdir -p "$tmp/fail-awk"
cat > "$tmp/fail-awk/awk" <<EOF
#!/bin/sh
echo 'awk: simulated I/O failure' >&2
exit 1
EOF
chmod +x "$tmp/fail-awk/awk"
run_path "$tmp/fail-awk"
if [ "$rc" -eq 2 ] && grep -q 'simulated I/O failure' <<<"$err"; then
  pass "a failure in awk blocks the push"
else fail "awk failure: rc=$rc err=[$err]"; fi

mkdir -p "$tmp/trunc-awk"
cat > "$tmp/trunc-awk/awk" <<EOF
#!/bin/sh
exec '${real_python}' - '${real_awk}' "\$@" <<'PY'
import os, subprocess, sys, tempfile
real_awk = sys.argv[1]
args = sys.argv[2:]
if not args:
    os.execv(real_awk, [real_awk])
infile = args[-1]
if os.path.isfile(infile):
    with open(infile, 'rb') as f:
        data = f.read()
    out = b'\n'.join(p.split(b'\0', 1)[0] for p in data.split(b'\n'))
    fd, stripped = tempfile.mkstemp(prefix='trunc-awk-')
    try:
        os.write(fd, out)
        os.close(fd)
        fd = None
        rc = subprocess.call([real_awk] + args[:-1] + [stripped])
    finally:
        if fd is not None:
            os.close(fd)
        try:
            os.unlink(stripped)
        except OSError:
            pass
    sys.exit(rc)
os.execv(real_awk, [real_awk] + args)
PY
EOF
chmod +x "$tmp/trunc-awk/awk"
run_path "$tmp/trunc-awk" "$(line nul-before "$nul_before" "$base")"
if [ "$rc" -eq 1 ] && grep -qxF '  - fixture.bin:1: Neon password' <<<"$err" && ! grep -qF "$tok" <<<"$err"; then
  pass "a NUL immediately before a credential is refused when awk truncates at NUL"
else fail "truncating awk: rc=$rc err=[$err]"; fi

mkdir -p "$tmp/fail-tr"
cat > "$tmp/fail-tr/tr" <<EOF
#!/bin/sh
echo 'tr: simulated I/O failure' >&2
exit 1
EOF
chmod +x "$tmp/fail-tr/tr"
run_path "$tmp/fail-tr"
if [ "$rc" -eq 2 ] && grep -q 'could not translate the diff' <<<"$err"; then
  pass "a failure translating NUL bytes blocks the push"
else fail "tr failure: rc=$rc err=[$err]"; fi

mkdir -p "$tmp/bsd-tr"
cat > "$tmp/bsd-tr/tr" <<EOF
#!${real_python}
import os, subprocess, sys
real_tr = '${real_tr}'
args = sys.argv[1:]
locale = os.environ.get('LC_ALL') or os.environ.get('LC_CTYPE') or os.environ.get('LANG') or ''
if locale in ('C', 'POSIX'):
    os.execv(real_tr, [real_tr] + args)
data = sys.stdin.buffer.read()
try:
    data.decode('utf-8')
except UnicodeDecodeError:
    sys.stderr.write('tr: Illegal byte sequence\\n')
    sys.exit(1)
sys.exit(subprocess.run([real_tr] + args, input=data).returncode)
EOF
chmod +x "$tmp/bsd-tr/tr"
run_path "$tmp/bsd-tr" "$(line bin-invalid "$bin_invalid" "$base")"
if [ "$rc" -eq 0 ] && [ -z "$err" ]; then
  pass "a binary file with invalid UTF-8 bytes passes when tr is BSD-like"
else fail "bsd-tr invalid-byte binary: rc=$rc err=[$err]"; fi
run_path "$tmp/bsd-tr" "$(line with-invalid "$with_invalid" "$base")"
if [ "$rc" -eq 1 ] && grep -qxF '  - env.txt:1: Neon password' <<<"$err" && ! grep -qF "$tok" <<<"$err"; then
  pass "a credential plus invalid UTF-8 bytes is refused when tr is BSD-like"
else fail "bsd-tr credential plus invalid bytes: rc=$rc err=[$err]"; fi

mkdir -p "$tmp/fail-cat"
cat > "$tmp/fail-cat/cat" <<EOF
#!/bin/sh
echo 'cat: simulated I/O failure' >&2
exit 1
EOF
chmod +x "$tmp/fail-cat/cat"
run_path "$tmp/fail-cat"
if [ "$rc" -eq 2 ] && grep -q 'could not read the added lines' <<<"$err"; then
  pass "a failure reading the added lines blocks the push"
else fail "added-line read failure: rc=$rc err=[$err]"; fi

mkdir -p "$tmp/fail-grep"
cat > "$tmp/fail-grep/grep" <<EOF
#!/bin/sh
for a in "\$@"; do
  case "\$a" in
    *npg_*)
      echo 'grep: simulated I/O failure' >&2
      exit 2
      ;;
  esac
done
exec '${real_grep}' "\$@"
EOF
chmod +x "$tmp/fail-grep/grep"
run_path "$tmp/fail-grep"
if [ "$rc" -eq 2 ] && grep -q 'simulated I/O failure' <<<"$err"; then
  pass "a failure in the credential grep blocks the push"
else fail "credential grep failure: rc=$rc err=[$err]"; fi

mkdir -p "$tmp/fail-mktemp"
cat > "$tmp/fail-mktemp/mktemp" <<EOF
#!/bin/sh
echo 'mktemp: simulated failure' >&2
exit 1
EOF
chmod +x "$tmp/fail-mktemp/mktemp"
run_path "$tmp/fail-mktemp"
if [ "$rc" -eq 2 ] && grep -q 'could not create a temporary folder' <<<"$err"; then
  pass "a failure creating the temporary folder blocks the push"
else fail "mktemp failure: rc=$rc err=[$err]"; fi

# A file of the scan that the shell cannot create. Bash and dash treat that fault in different ways.
real_mktemp=$(command -v mktemp)
mkdir -p "$tmp/fail-create"
cat > "$tmp/fail-create/mktemp" <<EOF
#!/bin/sh
d=\$('${real_mktemp}' -d) && mkdir "\$d/\$BLOCK_FILE" && printf '%s\n' "\$d"
EOF
chmod +x "$tmp/fail-create/mktemp"
for shell in sh bash 'bash --posix'; do
  for file in diff text added where hits type report; do
    # shellcheck disable=SC2031,SC2086 # a shell can have an option
    err=$(cd "$repo" && line npg "$with_npg" "$base" \
      | BLOCK_FILE=$file PATH="$tmp/fail-create:$PATH" $shell "$HOOK" 2>&1 >/dev/null)
    rc=$?
    if [ "$rc" -eq 2 ] && grep -q "/$file" <<<"$err" && grep -q 'BLOCKED: ' <<<"$err" && ! grep -qF "$tok" <<<"$err"; then
      pass "$shell: a scan file that cannot be created blocks the push: $file"
    else fail "$shell: cannot create $file: rc=$rc err=[$err]"; fi
  done
done

mkdir -p "$tmp/back\\new"
err=$(cd "$repo" && line npg "$with_npg" "$base" | TMPDIR="$tmp/back\\new" sh "$HOOK" 2>&1 >/dev/null)
rc=$?
if [ "$rc" -eq 1 ] && grep -qxF '  - env.txt:1: Neon password' <<<"$err"; then
  pass "a backslash in TMPDIR does not stop the scan"
else fail "backslash in TMPDIR: rc=$rc err=[$err]"; fi

mkdir -p "$tmp/relative/a=b"
err=$(cd "$tmp/relative" && line npg "$with_npg" "$base" | GIT_DIR="$repo/.git" TMPDIR='a=b' sh "$HOOK" 2>&1 >/dev/null)
rc=$?
if [ "$rc" -eq 1 ] && grep -qxF '  - env.txt:1: Neon password' <<<"$err" && [ -z "$(ls "$tmp/relative/a=b")" ]; then
  pass "a relative TMPDIR with an equals sign does not hide a credential"
else fail "relative TMPDIR: rc=$rc err=[$err]"; fi

# The first grep finds the line, and the grep that names its type fails.
mkdir -p "$tmp/fail-type"
cat > "$tmp/fail-type/grep" <<EOF
#!/bin/sh
for a in "\$@"; do
  case "\$a" in 'npg_[A-Za-z0-9]{8,}') exit 2 ;; esac
done
exec '${real_grep}' "\$@"
EOF
chmod +x "$tmp/fail-type/grep"
run_path "$tmp/fail-type"
if [ "$rc" -eq 2 ] && grep -q 'could not name' <<<"$err" && ! grep -qF "$tok" <<<"$err"; then
  pass "a failure naming the type blocks the push and prints no part of the line"
else fail "type grep failure: rc=$rc"; fi

for name in LITERAL GLOB NOGLOB ICASE; do
  err=$(cd "$repo" && line npg "$with_npg" "$base" | env "GIT_${name}_PATHSPECS=1" sh "$HOOK" 2>&1 >/dev/null)
  rc=$?
  if [ "$rc" -eq 1 ] && grep -qxF '  - env.txt:1: Neon password' <<<"$err"; then
    pass "GIT_${name}_PATHSPECS does not hide a credential"
  else fail "GIT_${name}_PATHSPECS: rc=$rc err=[$err]"; fi
done

# Diff settings that would hide added lines from a plain git diff.
git -C "$repo" config color.ui always
git -C "$repo" config diff.external true
printf 'env.txt -diff\n' > "$repo/.gitattributes"
run "$HOOK" "$(line npg "$with_npg" "$base")"
if [ "$rc" -eq 1 ]; then pass "colour, an external diff and a -diff attribute do not hide a credential"; else fail "diff config: rc=$rc err=[$err]"; fi
git -C "$repo" config --unset color.ui
git -C "$repo" config --unset diff.external
rm -f "$repo/.gitattributes"

# Settings that hide an added line from a diff in a subfolder, or from the log of a first commit.
git -C "$repo" config diff.relative true
git -C "$repo" config log.showRoot false
git -C "$repo" config diff.noprefix true
mkdir -p "$repo/sub"
err=$(cd "$repo/sub" && line npg "$with_npg" "$base" | sh "$HOOK" 2>&1 >/dev/null)
rc=$?
if [ "$rc" -eq 1 ] && grep -qxF '  - env.txt:1: Neon password' <<<"$err"; then pass "diff.relative does not hide a credential outside the folder"; else fail "diff.relative: rc=$rc err=[$err]"; fi
git -C "$repo" checkout -q --orphan rootless "$base"
root=$(commit env.txt "PGPASSWORD=$npg")
sha=$(commit env.txt 'PGPASSWORD=from-the-secret-manager')
run "$HOOK" "$(line rootless "$sha" "$zero")"
if [ "$rc" -eq 1 ] && grep -qxF "  - env.txt:1 in commit $root: Neon password" <<<"$err"; then pass "log.showRoot does not hide a credential in a first commit"; else fail "log.showRoot: rc=$rc err=[$err]"; fi
git -C "$repo" config --unset diff.relative
git -C "$repo" config --unset log.showRoot
git -C "$repo" config --unset diff.noprefix
git -C "$repo" checkout -q main

err=$(cd "$repo/sub" && line uri "$with_uri" "$base" | sh "$HOOK" 2>&1 >/dev/null)
rc=$?
if [ "$rc" -eq 1 ]; then pass "run from a subdirectory, the whole tree is scanned"; else fail "subdirectory: rc=$rc err=[$err]"; fi

sha256="$tmp/sha256"
if git init -q -b main --object-format=sha256 "$sha256" 2>/dev/null; then
  git -C "$sha256" config user.email selftest@example.com
  git -C "$sha256" config user.name selftest
  printf 'PGPASSWORD=%s\n' "$npg" > "$sha256/env.txt"
  git -C "$sha256" add -A && git -C "$sha256" commit -q -m env
  tip=$(git -C "$sha256" rev-parse HEAD)
  zero64=$(printf '%064d' 0)
  err=$(cd "$sha256" && printf 'refs/heads/main %s refs/heads/main %s\n' "$tip" "$zero64" | sh "$HOOK" 2>&1 >/dev/null)
  rc=$?
  if [ "$rc" -eq 1 ]; then pass "a new ref in a SHA-256 repo scans from its empty tree"; else fail "sha256 new ref: rc=$rc err=[$err]"; fi
  err=$(cd "$sha256" && printf '(delete) %s refs/heads/main %s\n' "$zero64" "$tip" | sh "$HOOK" 2>&1 >/dev/null)
  rc=$?
  if [ "$rc" -eq 0 ]; then pass "a ref deletion in a SHA-256 repo is skipped"; else fail "sha256 deletion: rc=$rc err=[$err]"; fi
else
  fail "this git cannot create a SHA-256 repository"
fi

run "$HOOK" ""
if [ "$rc" -eq 0 ]; then pass "an empty ref list passes"; else fail "empty ref list: rc=$rc"; fi

if (cd "$ROOT" && printf 'refs/heads/main %s refs/heads/main %s\n' "$(git rev-parse HEAD)" "$zero" | sh "$HOOK" 2>/dev/null); then
  pass "the factory's own tree passes, so the factory can push itself"
else fail "the guard refuses the factory's own tree"; fi

if refused "$HOOK"; then pass "every refusal case is refused"; else fail "the real guard missed $? refusal case(s)"; fi

mutant="$tmp/mutant.sh"
sed "s/^pattern=.*/pattern='\$^'/" "$HOOK" > "$mutant"
if cmp -s "$HOOK" "$mutant"; then
  fail "the mutation did not change the guard"
elif refused "$mutant"; then
  fail "a guard whose pattern matches nothing still passed every refusal case"
else
  pass "a guard whose pattern matches nothing fails the refusal cases"
fi

printf '\nsecret-guard selftest: %d passed, %d failed\n' "$passes" "$failures"
[ "$failures" -eq 0 ]
