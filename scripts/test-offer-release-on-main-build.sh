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
# feed without one); ASSETS is what main-build lists; DOWNLOAD_FAILS names a
# tag whose download fails.
cat > "$work/bin/gh" <<'STUB'
#!/usr/bin/env bash
echo "$*" >> "$CALLS"
feed() {
  mkdir -p "$2"
  if [[ $1 == none ]]; then echo "<rss/>"; else echo "      <sparkle:version>$1</sparkle:version>"; fi > "$2/appcast.xml"
}
case "$*" in
  "api repos/o/r/releases"*) printf '%b' "$ASSETS" ;;
  "release download $DOWNLOAD_FAILS "*) echo "download failed"; exit 1 ;;
  "release download v1.2.3 "*) feed "$RELEASE" "${!#}" ;;
  "release download main-build "*) feed "$MAIN" "${!#}" ;;
  "release upload main-build "*) cp "$4" "$UPLOADED" ;;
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
    GITHUB_REPOSITORY=o/r RELEASE="$2" MAIN="$3" ASSETS="${ASSETS-Ganymede-macOS.zip\nappcast.xml\n}" \
    DOWNLOAD_FAILS="${DOWNLOAD_FAILS:--}" \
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
run_case "replaces a feed with no build number" 609 none 0 609 "instead of build unknown"
run_case "fails on a release feed with no build number" none 543.95 1 nothing "no sparkle:version"
ASSETS='Ganymede-macOS.zip\n' run_case "main-build has no feed" 609 543.95 0 nothing "has no appcast.xml"
ASSETS='' run_case "no main-build" 609 543.95 0 nothing "has no appcast.xml"
DOWNLOAD_FAILS=main-build run_case "a failed download is an error" 609 543.95 1 nothing "download failed"

if ((fails)); then
  echo "$fails failed"
  exit 1
fi
