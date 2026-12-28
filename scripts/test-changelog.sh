#!/usr/bin/env bash
# Tests the changelog rules (cliff.toml and apps/web/cliff.toml) with
# git-cliff over a scratch repository: a squash merge with a body
# (ganymede#392, ganymede-ui#326), a merge commit, a `<tag>` in a title, a
# release commit, and a branch commit ending in "(#N)". Needs git-cliff.
#
# Usage: scripts/test-changelog.sh
set -euo pipefail

root=$(cd "$(dirname "$0")/.." && pwd)
command -v git-cliff > /dev/null || { echo "error: git-cliff not found" >&2; exit 1; }
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

export GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@example.invalid \
  GIT_COMMITTER_EMAIL=t@example.invalid GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1
cd "$work"
git init --quiet -b main repo
cd repo
clock=1700000000
# commit_as COMMITTER MESSAGE FILE: a commit touching FILE, one minute on.
# GitHub is the committer of what it merges; a branch commit's is its author.
commit_as() {
  clock=$((clock + 60))
  mkdir -p "$(dirname "$3")"
  echo "$2" >> "$3"
  git add -A
  GIT_COMMITTER_NAME=$1 GIT_COMMITTER_DATE="$clock +0000" GIT_AUTHOR_DATE="$clock +0000" \
    git commit --quiet -m "$2"
}

commit_as t base base
git tag v1.0.0
commit_as GitHub $'Squash with a body (#12)\n\nWhy.\n\nCloses #9 (#5)' apps/a
commit_as GitHub 'Stop a <pid> leak (#14)' apps/b
git switch --quiet -c branch
commit_as t 'Branch commit (#99)' apps/c
git switch --quiet main
clock=$((clock + 60))
GIT_COMMITTER_NAME=GitHub GIT_COMMITTER_DATE="$clock +0000" GIT_AUTHOR_DATE="$clock +0000" \
  git merge --quiet --no-ff branch -m $'Merge pull request #13 from o/branch\n\nA merged change'
commit_as GitHub 'Outside the apps (#16)' docs/d
commit_as GitHub 'Release 1.1.0 (#15)' apps/e

fails=0
# The repository's address, as the section's heading links the release. Both
# files must use it in their pull request links.
pr=$(sed -n 's|.*(\(https://github.com/[^/]*/ganymede\)/releases/tag/.*|\1/pull|p' "$root/cliff.toml")
# check NAME CONFIG EXPECTED [git-cliff arguments]: the list items of the
# new release's section, newest first.
check() {
  local name=$1 config=$2 want=$3 got
  shift 3
  got=$(git-cliff -c "$root/$config" --unreleased --tag v1.1.0 --strip header "$@" 2> /dev/null | grep '^- ' || true)
  if [[ "$got" == "$want" ]]; then
    echo "ok   $name"
  else
    echo "FAIL $name"
    diff <(echo "$want") <(echo "$got") || true
    fails=$((fails + 1))
  fi
}

check "cliff.toml" cliff.toml "- Outside the apps ([#16]($pr/16))
- A merged change ([#13]($pr/13))
- Stop a &lt;pid> leak ([#14]($pr/14))
- Squash with a body ([#12]($pr/12))"

# The apps' file, as scripts/release-apps.sh asks for it. Its page is not
# rendered by Vue, so "<pid>" stays.
check "apps/web/cliff.toml" apps/web/cliff.toml "- A merged change ([#13]($pr/13))
- Stop a <pid> leak ([#14]($pr/14))
- Squash with a body ([#12]($pr/12))" --include-path 'apps/**'

exit $((fails > 0))
