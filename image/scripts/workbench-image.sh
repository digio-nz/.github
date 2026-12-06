#!/usr/bin/env bash
# workbench-image: build the one workbench image in digio-nz/.github and publish it to GitHub's registry.
#
#   workbench-image.sh build [--tag <tag>] [--platform <p>] [--push] [--dry-run]   build here with the devcontainer CLI, so the features are baked in
#   workbench-image.sh publish [--ref <branch>] [--platform <p>] [--type release|trial] [--dry-run]
#                                                                                  run the Build image workflow and print the run URL
#   workbench-image.sh check --tag <tag>                                           run the linux/amd64 build with docker; check its user, home and tools against its build
#   workbench-image.sh status                                                      the newest tags in ghcr.io
#   workbench-image.sh test                                                        run the offline self-test
#
# The image is image/assets/image/devcontainer.json; its tools are references/tools.tsv (scripts/tools.sh).
# Image: ghcr.io/digio-nz/workbench:<tag>.
# The Build image workflow gives each image its version tag as the build id (TOOLS_REFRESH), so check takes a version tag.
# Exit 0 OK; 1 a finding: a wrong user or home, a missing tool, a tool that the build did not record; 2 bad usage; 3 an
# external call failed: an image that docker cannot pull or run, a registry that cannot be read.
set -euo pipefail

DIR="$(cd "$(dirname "$0")" && pwd -P)"
ROOT="$(cd "$DIR/../.." && pwd -P)"
CONFIG="image/assets/image/devcontainer.json"
GHCR="ghcr.io/digio-nz/workbench"
# The user and the home of the image: the Dockerfile's USERNAME and HOME.
IMAGE_USER=vscode
IMAGE_HOME=/home/vscode
usage() { sed -n '2,15p' "$0" | sed 's/^# \{0,1\}//' >&2; exit 2; }
die() { echo "workbench-image: $*" >&2; exit 2; }

tag=latest; type=release; platform=linux/amd64; push=0; dry=0; ref=main; tag_set=0
parse() {
  while [ $# -gt 0 ]; do
    case "$1" in
      --tag) [ $# -ge 2 ] || usage; tag="$2"; tag_set=1; shift 2 ;;
      --type) [ $# -ge 2 ] || usage; type="$2"; shift 2 ;;
      --platform) [ $# -ge 2 ] || usage; platform="$2"; shift 2 ;;
      --ref) [ $# -ge 2 ] || usage; ref="$2"; shift 2 ;;
      --push) push=1; shift ;;
      --dry-run) dry=1; shift ;;
      *) usage ;;
    esac
  done
}
show_or_run() { if [ "$dry" = 1 ]; then echo "would run: $*"; else echo "run: $*"; "$@"; fi; }

# The check that runs in the image, with the tag as $1: the user, the home, then tools.sh check from the image's own copy,
# against the record that the build wrote into the image.
# shellcheck disable=SC2016 # the container expands these
IMAGE_CHECK='printf "user: %s\nhome: %s\n" "$(id -un)" "$HOME"; /opt/digio/tools/tools.sh check --record /opt/digio/tools/installed.tsv --build "$1"'

cmd_check() {
  local out rc=0 last user home missing failed finding findings=()
  [ "$tag_set" = 1 ] || die "check needs --tag <tag>, the version tag of a build"
  out="$(docker run --rm --pull always --platform linux/amd64 --entrypoint bash "$GHCR:$tag" -c "$IMAGE_CHECK" check "$tag" 2>&1)" || rc=$?
  printf '%s\n' "$out" | grep -E '^(user|home): |^[a-z0-9][a-z0-9.-]* (present|missing)|^tools: ' || true
  last="$(printf '%s\n' "$out" | grep -E '^tools: [0-9]+ present, [0-9]+ missing, [0-9]+ failed$' | tail -n 1 || true)"
  if [ -z "$last" ]; then
    printf '%s\n' "$out" | tail -n 5 >&2
    echo "check: docker did not run the linux/amd64 build of $GHCR:$tag, or it did not run the tool check (exit $rc)" >&2
    exit 3
  fi
  user="$(printf '%s\n' "$out" | sed -n 's/^user: //p' | head -n 1)"
  home="$(printf '%s\n' "$out" | sed -n 's/^home: //p' | head -n 1)"
  [ "$user" = "$IMAGE_USER" ] || findings+=("runs as user '$user', not $IMAGE_USER")
  [ "$home" = "$IMAGE_HOME" ] || findings+=("has the home '$home', not $IMAGE_HOME")
  missing="$(printf '%s\n' "$out" | sed -n 's/^\([a-z0-9][a-z0-9.-]*\) missing$/\1/p' | paste -sd' ' -)"
  failed="$(printf '%s\n' "$out" | sed -n 's/^\([a-z0-9][a-z0-9.-]*\) present[^;]*; .*$/\1/p' | sort -u | paste -sd' ' -)"
  [ -z "$missing" ] || findings+=("is missing: $missing")
  [ -z "$failed" ] || findings+=("differs from what build $tag recorded: $failed")
  if [ "${#findings[@]}" = 0 ] && [ "$rc" -ne 0 ]; then findings+=("tool check failed (exit $rc)"); fi
  if [ "${#findings[@]}" = 0 ]; then
    echo "check: workbench:$tag runs as $IMAGE_USER in $IMAGE_HOME and has each tool at the version that build $tag recorded"
    return
  fi
  for finding in "${findings[@]}"; do echo "check: workbench:$tag $finding" >&2; done
  exit 1
}

cmd="${1:-}"; shift || true
case "$cmd" in
  test) exec bash "$DIR/workbench-image-selftest.sh" ;;
  build)
    parse "$@"
    [ -f "$ROOT/$CONFIG" ] || die "no $CONFIG under $ROOT"
    TOOLS_REFRESH="${TOOLS_REFRESH:-$(date -u +%s)}"; export TOOLS_REFRESH
    args=(npx --yes @devcontainers/cli build --workspace-folder "$ROOT" --config "$ROOT/$CONFIG" --image-name "$GHCR:$tag" --platform "$platform")
    [ "$push" = 1 ] && args+=(--push)
    if [ "$dry" = 0 ]; then
      hooks_dir="$ROOT/image/.build/hooks"
      [ ! -e "$hooks_dir" ] || die "$hooks_dir already exists"
      mkdir -p "${hooks_dir%/*}"
      trap 'rm -rf "$hooks_dir"; rmdir "${hooks_dir%/*}" 2>/dev/null || true' EXIT
      # Bake the live hooks tree into the image (secret-guard + committed shims). Fail closed if the guard is missing.
      cp -a "$ROOT/hooks" "$hooks_dir" || die "cannot stage hooks into $hooks_dir"
      { [ -r "$hooks_dir/pre-push/secret-guard.sh" ] && [ -x "$hooks_dir/shims/pre-push" ]; } \
        || die "staged hooks lack secret-guard or pre-push shim"
    fi
    show_or_run "${args[@]}"
    echo "image: $GHCR:$tag, build $TOOLS_REFRESH"
    ;;
  publish)
    platform=linux/amd64,linux/arm64; parse "$@"
    case "$type" in release | trial) ;; *) die "type must be release or trial, got '$type'" ;; esac
    # The publish job checks the linux/amd64 build, so each run builds it.
    case "$platform" in linux/amd64 | linux/amd64,linux/arm64) ;; *) die "platform must be linux/amd64 or linux/amd64,linux/arm64, got '$platform'" ;; esac
    [ "$ref" = main ] || [ "$type" = trial ] || echo "note: a $type run from $ref is a trial; only main moves latest" >&2
    args=(gh workflow run build-image.yml --repo digio-nz/.github --ref "$ref")
    [ "$dry" = 1 ] && { echo "would run: ${args[*]} -f platforms=$platform -f type=$type"; exit 0; }
    "${args[@]}" -f "platforms=$platform" -f "type=$type" >/dev/null || exit 3
    sleep 3
    url="$(gh run list --repo digio-nz/.github --workflow build-image.yml --limit 1 --json url --jq '.[0].url')" || exit 3
    echo "run: $url"
    ;;
  check) parse "$@"; cmd_check ;;
  status)
    [ $# -eq 0 ] || usage
    echo "ghcr: $(gh api "orgs/digio-nz/packages/container/workbench/versions?per_page=3" --jq '[.[] | .metadata.container.tags[]] | join(" ")' 2>/dev/null || echo 'unreadable (needs read:packages)')"
    ;;
  *) usage ;;
esac
