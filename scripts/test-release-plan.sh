#!/usr/bin/env bash
# Tests scripts/release-plan.sh in a scratch repository with a stub `gh`:
# which release.yml runs publish, build or do nothing (#1402).
#
# Usage: scripts/test-release-plan.sh
set -euo pipefail

here=$(cd "$(dirname "$0")" && pwd)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
mkdir "$work/bin"
cat > "$work/bin/gh" <<'STUB'
#!/bin/sh
# Knows release.yml's runs only: asked about another workflow, it fails.
case $2 in
  */actions/workflows/release.yml/runs*) echo "$LAST" ;;
  *) exit 1 ;;
esac
STUB
chmod +x "$work/bin/gh"

git init -q -b main "$work/origin"
cd "$work/origin"
git config user.email t@example.invalid
git config user.name t
git config commit.gpgsign false
git config uploadpack.allowAnySHA1InWant true
# commit FILE LINE: appends the line and prints the commit.
commit() {
  mkdir -p "$(dirname "$1")"
  echo "$2" >> "$1"
  git add -A
  git commit -qm "$1"
  git rev-parse HEAD
}
printf '[workspace.package]\nversion = "0.1.0"\n' > Cargo.toml
first=$(commit CHANGELOG.md '## [0.1.0]')
git tag v0.1.0
code=$(commit crates/a.rs one)
docs=$(commit docs/a.md one)
readme=$(commit crates/README.md one)
skill=$(commit plugins/ganymede-journal/skills/journal/SKILL.md one)
sed -i.bak 's/0\.1\.0/0.2.0/' Cargo.toml
rm Cargo.toml.bak
release=$(commit CHANGELOG.md '## [0.2.0]')
after=$(commit crates/a.rs two)
image=$(commit docs/a.svg one)
page=$(commit site/index.html one)
sed -i.bak 's/0\.2\.0/0.3.0/' Cargo.toml
rm Cargo.toml.bak
unlisted=$(commit crates/a.rs three)
sed -i.bak 's/0\.3\.0/0.4.0/' Cargo.toml
rm Cargo.toml.bak
tagged=$(commit CHANGELOG.md '## [0.4.0]')
git tag v0.4.0

fails=0
# check NAME EXPECTED EVENT COMMIT [ENV=VALUE...]: runs the plan in a
# checkout of COMMIT like the workflow's; EXPECTED is `release publish
# apps build_any`, or `error`.
check() {
  local name=$1 want=$2 event=$3 sha=$4 out got
  shift 4
  rm -rf "$work/checkout"
  git init -q "$work/checkout"
  git -C "$work/checkout" remote add origin "$work/origin"
  git -C "$work/checkout" fetch -q --depth=2 origin "$sha"
  git -C "$work/checkout" checkout -q FETCH_HEAD
  if out=$(cd "$work/checkout" && env PATH="$work/bin:$PATH" GITHUB_REPOSITORY=o/r GITHUB_RUN_ID=1 \
    GITHUB_REF=refs/heads/main GITHUB_REF_TYPE=branch GITHUB_REF_NAME=main GITHUB_SHA="$sha" \
    GITHUB_EVENT_NAME="$event" GITHUB_RUN_ATTEMPT=1 BEFORE='' LAST='' "$@" \
    "$here/release-plan.sh" 2> "$work/err"); then
    got=$(sed -n 's/^\(release\|publish\|apps\|build_any\)=//p' <<< "$out" | tr '\n' ' ')
  else
    got='error '
  fi
  if [[ "$got" == "$want " ]]; then
    echo "ok: $name"
  else
    echo "FAIL: $name: got '$got', expected '$want'"
    cat "$work/err"
    fails=$((fails + 1))
  fi
}

check "a push that isn't a release builds nothing" "false false false false" push "$code"
check "a release commit publishes" "true true true true" push "$release"
check "a release commit below others in its push publishes" "true true true true" push "$after" BEFORE="$skill"
check "a push after the release commit builds nothing" "false false false false" push "$after" BEFORE="$release"
check "a new version without a changelog section isn't a release" "false false false false" push "$unlisted"
check "a version that is tagged isn't released again" "false false false false" push "$tagged"
check "a manual run on main builds" "false false true true" workflow_dispatch "$code"
check "a tag publishes" "false true true true" push "$first" \
  GITHUB_REF=refs/tags/v0.1.0 GITHUB_REF_TYPE=tag GITHUB_REF_NAME=v0.1.0
check "a tag for another version fails" error push "$first" \
  GITHUB_REF=refs/tags/v9.0.0 GITHUB_REF_TYPE=tag GITHUB_REF_NAME=v9.0.0
check "a pull request builds" "false false false true" pull_request "$code" GITHUB_REF=refs/pull/1/merge
check "the schedule never publishes" "false false false true" schedule "$release"
check "a night at the same commit builds nothing" "false false false false" schedule "$code" LAST="$code"
check "a night after docs only builds nothing" "false false false false" schedule "$readme" LAST="$code"
check "a night after an image in docs builds nothing" "false false false false" schedule "$image" LAST="$after"
check "a night after a site page builds nothing" "false false false false" schedule "$page" LAST="$image"
check "a night after a skill changed builds" "false false false true" schedule "$skill" LAST="$readme"
check "a night after code several commits back builds" "false false false true" schedule "$readme" LAST="$first"
check "a night after an unknown commit builds" "false false false true" schedule "$docs" \
  LAST=1111111111111111111111111111111111111111
check "a re-run of an old night fails" error schedule "$code" GITHUB_RUN_ATTEMPT=2
check "a re-run of tonight's run builds" "false false false true" schedule "$tagged" GITHUB_RUN_ATTEMPT=2
check "a re-run of an old push builds nothing" "false false false false" push "$code" GITHUB_RUN_ATTEMPT=2
check "a re-run of an old release publishes" "true true true true" push "$release" GITHUB_RUN_ATTEMPT=2
exit "$((fails > 0))"
