#!/usr/bin/env bash
# Offers a release just published to Macs on the Bleeding edge channel
# (#1495): copies its appcast.xml over the one on the rolling `main-build`
# prerelease, which that channel reads. Without this they wait for the next
# nightly Mac build (apple-main-build.yml).
#
#   scripts/offer-release-on-main-build.sh RELEASE_TAG
#
# The feed is copied as it is: it is signed, and its download is the
# release's own zip. The next main build is numbered above the release
# (scripts/apple-build-number.sh) and replaces the feed again. It copies
# nothing when `main-build` offers the same build or a newer one, or has no
# feed.
#
# Needs GH_TOKEN (contents: write) and GITHUB_REPOSITORY; MAIN_TAG defaults
# to main-build.
set -euo pipefail

release=${1:?usage: scripts/offer-release-on-main-build.sh RELEASE_TAG}
main=${MAIN_TAG:-main-build}
repo=$GITHUB_REPOSITORY
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

# The build number a feed offers. `sed -n 1p` rather than `head`, which
# could close the pipe early under pipefail.
build() {
  sed -n 's:.*<sparkle\:version>\([0-9][0-9.]*\)</sparkle\:version>.*:\1:p' "$1" | sed -n 1p
}

# Listed first, so that a download that fails is an error and not "no feed".
assets=$(gh api "repos/$repo/releases" --paginate \
  --jq ".[] | select(.tag_name == \"$main\") | .assets[].name")
if ! grep -qx appcast.xml <<< "$assets"; then
  echo "::notice::$main has no appcast.xml; its next Mac build adds one"
  exit 0
fi

gh release download "$release" --repo "$repo" --pattern appcast.xml --dir "$work/release"
gh release download "$main" --repo "$repo" --pattern appcast.xml --dir "$work/main"
new=$(build "$work/release/appcast.xml")
old=$(build "$work/main/appcast.xml")
[[ -n "$new" ]] || {
  echo "::error::no sparkle:version in $release's appcast.xml" >&2
  exit 1
}
# An unreadable feed on main-build ($old empty) is replaced.
if [[ "$(printf '%s\n%s\n' "$old" "$new" | sort -V | tail -n 1)" == "$old" ]]; then
  echo "::notice::$main offers build $old, not older than $release's $new: left as it is"
  exit 0
fi
gh release upload "$main" "$work/release/appcast.xml" --repo "$repo" --clobber
echo "$main now offers $release (build $new) instead of build ${old:-unknown}"
