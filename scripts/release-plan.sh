#!/usr/bin/env bash
# Decides what a release.yml run builds, and prints its `version` job's
# outputs as key=value lines (release.yml says what each means). Anything
# else goes to stderr.
#
#   scripts/release-plan.sh
#
# Run at the root of a checkout with HEAD^, in GitHub Actions: it reads
# GITHUB_REF, GITHUB_REF_TYPE, GITHUB_REF_NAME, GITHUB_SHA,
# GITHUB_EVENT_NAME, GITHUB_RUN_ATTEMPT, and BEFORE (github.event.before).
# A scheduled run also needs what scripts/last-nightly.sh does.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)

version=$(sed -n '/^\[workspace.package\]/,/^\[/s/^version = "\(.*\)"/\1/p' Cargo.toml)
test -n "$version"
if [[ "$GITHUB_REF_TYPE" == tag && "$GITHUB_REF_NAME" != "v$version" ]]; then
  echo "::error::tag $GITHUB_REF_NAME does not match workspace version $version" >&2
  exit 1
fi
label=$version display=$version build='' release=false
if [[ "$GITHUB_REF" == refs/heads/main ]]; then
  # A release commit changed the version, has a CHANGELOG.md
  # section for it, and isn't tagged yet. Only that commit: a later
  # merge before the tag would ship a change its notes don't list.
  # A push compares with what main was before it, so a release PR
  # merged by rebase with several commits still counts; a manual
  # run compares with HEAD^.
  base=HEAD^
  if [[ "$GITHUB_EVENT_NAME" == push && -n "$BEFORE" && "$BEFORE" != 0000000000000000000000000000000000000000 ]] &&
    git fetch --quiet --depth=1 origin "$BEFORE" 2> /dev/null; then
    base=$BEFORE
  fi
  previous=$(git show "$base:Cargo.toml" 2> /dev/null |
    sed -n '/^\[workspace.package\]/,/^\[/s/^version = "\(.*\)"/\1/p' || true)
  # Never from the schedule: it could find a release commit whose
  # own run is still building, or failed and is being looked at.
  if [[ "$GITHUB_EVENT_NAME" != schedule && "$previous" != "$version" ]] &&
    grep -q "^## \[$version\]" CHANGELOG.md &&
    ! git ls-remote --exit-code --tags origin "refs/tags/v$version" > /dev/null; then
    release=true
    echo "Release commit: publishing v$version" >&2
  else
    build="main.${GITHUB_SHA::12}"
    label=main display="$version+$build"
  fi
fi
publish=$release
apps=$release
if [[ "$GITHUB_REF_TYPE" == tag ]]; then
  publish=true
  apps=true
fi
if [[ "$GITHUB_EVENT_NAME" == workflow_dispatch ]]; then
  apps=true
fi

# Whether there is anything to build. A push to main that isn't a release
# commit builds nothing: the nightly run does (#1402).
build_any=true
if [[ "$GITHUB_REF" == refs/heads/main && "$release" != true ]]; then
  if [[ "$GITHUB_EVENT_NAME" == push ]]; then
    echo "Not a release commit: the nightly run builds it" >&2
    build_any=false
  else
    # A re-run of an older run would put its older files on `main-build`, and
    # later nights, seeing no change since a newer one, would leave them there.
    if [[ "${GITHUB_RUN_ATTEMPT:-1}" != 1 ]]; then
      head=$(git ls-remote origin refs/heads/main | cut -f1)
      if [[ "$head" != "$GITHUB_SHA" ]]; then
        echo "::error::main is at ${head::12}, not ${GITHUB_SHA::12}: start a manual run on main instead" >&2
        exit 1
      fi
    fi
  fi
  if [[ "$GITHUB_EVENT_NAME" == schedule ]]; then
    # The paths release.yml's push trigger ignores can't change a build,
    # except the skills the server compiles in (mcp/skills.rs). Any doubt
    # (no earlier run, a commit that can't be fetched) builds.
    last=$("$here/last-nightly.sh" release.yml)
    if [[ -n "$last" ]] && git fetch --quiet --depth=1 origin "$last" >&2 &&
      git diff --quiet "$last" HEAD -- . ':(exclude)docs' ':(exclude)site' ':(exclude)*.md' &&
      git diff --quiet "$last" HEAD -- plugins/ganymede-journal/skills; then
      echo "Nothing to build since ${last::12}, the last nightly run" >&2
      build_any=false
    fi
  fi
fi

echo "version=$version"
echo "label=$label"
echo "display=$display"
echo "build=$build"
echo "release=$release"
echo "publish=$publish"
echo "apps=$apps"
echo "build_any=$build_any"
