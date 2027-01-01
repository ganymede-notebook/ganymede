#!/usr/bin/env bash
# Tests scripts/release.sh in a scratch repository with a bare origin, the
# real scripts/release-pins.sh, and stubs for cargo, cargo-release,
# git-cliff, curl, npm and gh on PATH. jq, git and node are real.
#
# Usage: scripts/test-release.sh
set -euo pipefail

here=$(cd "$(dirname "$0")" && pwd)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
mkdir "$work/bin"

# cargo: `release` bumps Cargo.toml to 1.1.0 (or $STATE/version) and commits
# when given --execute; a file $STATE/release-fails makes it fail.
cat > "$work/bin/cargo" <<'STUB'
#!/usr/bin/env bash
case "$1" in
  release)
    [[ ! -e "$STATE/release-fails" ]] || exit 1
    for arg in "$@"; do
      [[ "$arg" == --execute || "$arg" == -x ]] || continue
      version=$(cat "$STATE/version" 2> /dev/null || echo 1.1.0)
      sed -i.bak "s/^version = .*/version = \"$version\"/" Cargo.toml && rm Cargo.toml.bak
      git commit --quiet --all -m "Release $version"
    done ;;
  update) ;;
  *) exit 1 ;;
esac
STUB
for tool in cargo-release git-cliff npm; do
  printf '#!/bin/sh\nexit 0\n' > "$work/bin/$tool"
done
# npm's latest cdp-kernel is the pinned one.
printf '#!/bin/sh\necho %s\n' "'{\"version\":\"1.0.0\"}'" > "$work/bin/curl"

# gh: the issue, the PR and the preview's run are files in $STATE.
# $STATE/fail-issue, fail-pr or fail-preview makes that step fail once.
cat > "$work/bin/gh" <<'STUB'
#!/usr/bin/env bash
echo "$1 $2" >> "$STATE/calls"
once() { [[ -e "$STATE/$1" ]] && rm "$STATE/$1"; }
case "$1 $2" in
  "pr view")
    [[ -e "$STATE/pr" ]] || exit 1
    case "$*" in *"--json state"*) echo OPEN ;; *) echo https://example.invalid/pull/2 ;; esac ;;
  "issue list") [[ ! -e "$STATE/issue" ]] || echo 7 ;;
  "issue create")
    ! once fail-issue || exit 1
    : > "$STATE/issue"
    echo https://example.invalid/issues/7 ;;
  "pr create")
    ! once fail-pr || exit 1
    printf '%s\n' "$@" > "$STATE/pr" ;;
  "workflow run")
    ! once fail-preview || exit 1
    printf '%s ' "$@" > "$STATE/preview" ;;
  *) exit 1 ;;
esac
STUB
chmod +x "$work/bin/"*

export PATH="$work/bin:$PATH" GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@example.invalid \
  GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@example.invalid \
  GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1

# new_repo NAME: sets $repo (a clone on main), $origin and $STATE.
new_repo() {
  origin=$work/$1-origin.git
  repo=$work/$1
  export STATE=$work/$1-state
  mkdir "$STATE"
  git init --quiet --bare -b main "$origin"
  git init --quiet -b main "$repo"
  cd "$repo"
  mkdir -p scripts .github/workflows apps/web apps/apple clients/python docs site
  # The files release.sh reads by name when it lists Unreleased notes.
  for f in README.md apps/web/README.md apps/apple/README.md clients/python/README.md; do
    echo '# Readme' > "$f"
  done
  cp "$here/release.sh" "$here/release-pins.sh" scripts/
  printf '[workspace.package]\nversion = "1.0.0"\n' > Cargo.toml
  printf "env:\n  CDP_KERNEL_VERSION: \${{ github.event_name == 'schedule' && 'latest' || '1.0.0' }}\n" \
    > .github/workflows/ci.yml
  printf '      CDP_KERNEL_VERSION: 1.0.0\n' > .github/workflows/apps.yml
  echo '{"dependencies":{"@ganymede-notebook/cdp-kernel":"1.0.0"}}' > apps/web/package.json
  echo '# Changelog' > CHANGELOG.md
  # A real note, the template in a fence, the words in prose, and the
  # landing page's free form (#491).
  printf '# Real\n\n> [!NOTE]\n> **Unreleased.** Real note.\n' > docs/real.md
  # shellcheck disable=SC2016 # literal backticks
  printf '```md\n> [!NOTE]\n> **Unreleased.** Template.\n```\n\nKeep `**Unreleased.**` as is.\n\nThe words **Unreleased.** in prose.\n\n> Keep `**Unreleased.**` in code.\n' \
    > docs/development.md
  echo '<p>Unreleased. Landing note.</p>' > site/index.html
  git add -A
  git commit --quiet -m base
  git remote add origin "$origin"
  git push --quiet -u origin main
}

fails=0
status=0
out=
release() {
  status=0
  out=$(scripts/release.sh "$@" 2>&1) || status=$?
}
# check NAME COMMAND...: the command must succeed.
check() {
  local name=$1
  shift
  if "$@"; then
    echo "ok   $name"
  else
    echo "FAIL $name (status $status)"
    printf '%s\n' "$out"
    fails=$((fails + 1))
  fi
}
# shellcheck disable=SC2329 # run through check
says() { grep -Eq -- "$1" <<< "$out"; }
# shellcheck disable=SC2329
silent_on() { ! says "$1"; }
calls() { grep -c -- "$1" "$STATE/calls" 2> /dev/null || true; }

new_repo dry
before=$(git rev-parse HEAD)
release minor
check "dry run succeeds" test "$status" = 0
check "dry run commits nothing" test "$(git rev-parse HEAD) $(git status --porcelain)" = "$before "
check "dry run stays on main" test "$(git branch --show-current)" = main
check "dry run pushes nothing" test "$(git ls-remote --heads origin | wc -l)" -eq 1

# A rolling main-build tag that moved on origin since it was fetched.
new_repo tag
git tag main-build
git push --quiet origin main-build
git commit --quiet --allow-empty -m later
git push --quiet origin main
git -C "$origin" tag -f main-build main > /dev/null
release minor
check "a stale local main-build tag does not stop it (#1227)" test "$status" = 0

new_repo named
: > "$STATE/release-fails"
release minor
check "a failing command fails the run" test "$status" != 0
check "and is named (#1227)" says 'error: line [0-9]+: cargo release .* failed'
git remote set-url origin "$work/nowhere"
release minor
check "a failing fetch is named" says 'error: line [0-9]+: git fetch .* failed'

# Fails at the issue, then at the PR; each rerun picks up there (#572).
new_repo resume
: > "$STATE/fail-issue"
release minor --execute
check "fails when the issue cannot be opened" test "$status" != 0
check "the release branch was pushed" git -C "$origin" show-ref --quiet refs/heads/release/v1.1.0
check "lists real notes (#491)" says '^docs/real.md:4:'
check "lists the landing page" says '^site/index.html:1:'
check "not the template or prose (#491)" silent_on 'docs/development.md:'
pushed=$(git rev-parse HEAD)
check "main is put back on origin's" test "$(git rev-parse main)" = "$(git rev-parse origin/main)"

: > "$STATE/fail-pr"
release minor --execute
check "a rerun after the push resumes" says 'Resuming the release of 1.1.0'
check "and opens the issue" test -e "$STATE/issue"
check "then fails at the PR" test "$status" != 0

release minor --execute
check "a rerun after the issue opens the PR" test "$status" = 0
check "without a second issue (#572)" test "$(calls 'issue create')" = 2
check "the PR closes that issue" grep -q 'Closes #7' "$STATE/pr"
check "the PR lists the notes" grep -q '^docs/real.md:4:' "$STATE/pr"
# The download goes in a directory of the run's own, and nothing after a
# failed step runs.
# shellcheck disable=SC2016 # the body has $run literally
saving='run=<run ID>
gh run download $run -n release-notes -D /tmp/notes-$run &&
  node scripts/release-notes.mjs save v1.1.0 /tmp/notes-$run/notes.md /tmp/notes-$run/source.md &&
  git add release-notes/v1.1.0.md &&
  git commit -m "Release notes for v1.1.0" &&
  git push'
check "the PR says how to save the written notes" test "$(sed -n '/^run=/,/git push$/p' "$STATE/pr")" = "$saving"
check "and that a check waits for them (#1626)" grep -q 'check fails until the file is saved' "$STATE/pr"
# shellcheck disable=SC2016 # literal backticks
check "and names the line that skips it" grep -q '`No written notes:`' "$STATE/pr"
check "a preview of the notes starts on the branch" test "$(cat "$STATE/preview")" = \
  'workflow run release-notes.yml --ref release/v1.1.0 -f tag=v1.1.0 '
check "once" test "$(calls 'workflow run')" = 1

release minor --execute
check "a rerun after the PR succeeds" says 'already open'
check "and creates nothing" test "$(calls 'issue create') $(calls 'pr create')" = "2 2"
check "and adds no commit" test "$(git rev-parse HEAD)" = "$pushed"

new_repo preview
: > "$STATE/fail-preview"
release minor --execute
check "a preview that can't start does not fail the release" test "$status" = 0
check "and says how to start it" says 'warning: .*gh workflow run release-notes.yml --ref release/v1.1.0 -f tag=v1.1.0'

new_repo prerelease
echo 1.1.0-rc.1 > "$STATE/version"
release 1.1.0-rc.1 --execute
check "a prerelease succeeds" test "$status" = 0
check "starts no preview" test "$(calls 'workflow run')" = 0
check "and its PR says nothing of written notes" test "$(grep -c 'release-notes' "$STATE/pr")" = 0

# A shallow clone is unshallowed, so the changelog sees every merge.
new_repo deep
git commit --quiet --allow-empty -m one
git commit --quiet --allow-empty -m two
git push --quiet origin main
git clone --quiet --depth 1 "file://$origin" "$work/shallow"
cd "$work/shallow"
release minor
check "a shallow clone succeeds" test "$status" = 0
check "and says so" says 'Shallow clone'
check "and is unshallowed" test "$(git rev-parse --is-shallow-repository)" = false

exit $((fails > 0))
