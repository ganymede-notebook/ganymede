#!/usr/bin/env bash
# Tests scripts/offer-release-on-main-build.sh with a stub `gh` on PATH that
# records its calls and writes made-up feeds (#1495).
#
# Usage: scripts/test-offer-release-on-main-build.sh
set -euo pipefail

here=$(cd "$(dirname "$0")" && pwd)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
mkdir "$work/bin"

# RELEASE and MAIN are the build numbers the two feeds offer ("none" for a
# feed without one); ASSETS is the tag and assets main-build lists, empty
# when it doesn't exist (needs jq); DOWNLOAD_FAILS names a tag whose download fails. An
# upload over a listed feed needs --clobber, as with the real gh, which
# deletes the old asset first: with UPLOAD_FAILS=1 the feed is then gone.
cat > "$work/bin/gh" <<'STUB'
#!/usr/bin/env bash
echo "$*" >> "$CALLS"
feed() {
  mkdir -p "$2"
  if [[ $1 == none ]]; then echo "<rss/>"; else echo "      <sparkle:version>$1</sparkle:version>"; fi > "$2/appcast.xml"
}
case "$*" in
  "api repos/o/r/releases --paginate --jq "*)
    # The script's own filter, on main-build (when it exists) and a release.
    printf '%b' "$ASSETS" | jq -Rn '[inputs] |
      [{tag_name: "v1.2.3", assets: [{name: "appcast.xml"}]}] +
      if length == 0 then [] else [{tag_name: .[0], assets: [.[1:][] | {name: .}]}] end' |
      jq -r "${!#}" ;;
  "release download $DOWNLOAD_FAILS "*) echo "download failed"; exit 1 ;;
  "release download v1.2.3 "*) feed "$RELEASE" "${!#}" ;;
  "release download main-build "*)
    [[ $ASSETS == *appcast.xml* ]] || { echo "no assets match the file pattern"; exit 1; }
    feed "$MAIN" "${!#}" ;;
  "release upload main-build "*)
    if [[ $ASSETS == *appcast.xml* && " $* " != *" --clobber "* ]]; then
      echo "asset under the same name already exists: [appcast.xml]"
      exit 1
    fi
    [[ ${UPLOAD_FAILS:-0} == 0 ]] || { echo "upload failed"; exit 1; }
    cp "$4" "$UPLOADED" ;;
  *) exit 2 ;;
esac
STUB
chmod +x "$work/bin/gh"

fails=0
# run_case NAME RELEASE MAIN EXPECTED_STATUS EXPECTED_UPLOAD (a build number
# or "nothing") EXPECTED_OUTPUT
run_case() {
  local status=0 uploaded=nothing
  rm -f "$work/uploaded"
  : > "$work/calls"
  env PATH="$work/bin:$PATH" CALLS="$work/calls" UPLOADED="$work/uploaded" GH_TOKEN=x \
    GITHUB_REPOSITORY=o/r RELEASE="$2" MAIN="$3" ASSETS="${ASSETS-main-build\nGanymede-macOS.zip\nappcast.xml\n}" \
    DOWNLOAD_FAILS="${DOWNLOAD_FAILS:--}" UPLOAD_FAILS="${UPLOAD_FAILS:-0}" \
    "$here/offer-release-on-main-build.sh" v1.2.3 > "$work/out" 2>&1 || status=$?
  if [[ -f "$work/uploaded" ]]; then
    uploaded=$(sed -n 's:.*<sparkle\:version>\(.*\)</sparkle\:version>.*:\1:p' "$work/uploaded")
  fi
  if [[ $status == "$4" && $uploaded == "$5" ]] && grep -q -- "$6" "$work/out"; then
    echo "ok   $1"
  else
    echo "FAIL $1 (status $status, uploaded $uploaded)"
    cat "$work/calls" "$work/out"
    fails=$((fails + 1))
  fi
}

run_case "offers a newer release" 609 543.95 0 609 "now offers v1.2.3 (build 609)"
run_case "compares numbers, not text" 1000 999.7 0 1000 "now offers"
run_case "keeps a main build above the release" 609 609.96 0 nothing "left as it is"
run_case "keeps the release already offered" 609 609 0 nothing "left as it is"
run_case "replaces a feed with no build number" 609 none 0 609 "before: no build"
run_case "fails on a release feed with no build number" none 543.95 1 nothing "no sparkle:version"
ASSETS='' run_case "no main-build prerelease" 609 543.95 0 nothing "there is no main-build"
# An upload that fails after the old feed was deleted, then the re-run.
UPLOAD_FAILS=1 run_case "a failed upload is an error" 609 543.95 1 nothing "upload failed"
ASSETS='main-build\nGanymede-macOS.zip\n' run_case "the re-run puts a feed back" 609 543.95 0 609 "now offers"
ASSETS='main-build\n' run_case "main-build with no assets gets a feed" 609 543.95 0 609 "now offers"
DOWNLOAD_FAILS=main-build run_case "a failed download is an error" 609 543.95 1 nothing "download failed"

if ((fails)); then
  echo "$fails failed"
  exit 1
fi
