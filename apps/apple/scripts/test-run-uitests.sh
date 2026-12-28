#!/usr/bin/env bash
# Tests that run-uitests.sh and capture-screenshots.sh fail when a
# Simulator doesn't boot (ganymede-ui#1341, #1344), with stubs for xcrun,
# xcodebuild, jupyter and the ganymede CLI. Runs on Linux and macOS.
#
# Usage: apps/apple/scripts/test-run-uitests.sh
set -euo pipefail

here=$(cd "$(dirname "$0")" && pwd)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
mkdir "$work/bin" "$work/home"

# xcrun: `simctl bootstatus` fails with 3 for each UDID in $BOOT_FAILS;
# xcresulttool writes an empty manifest.
cat > "$work/bin/xcrun" <<'STUB'
#!/usr/bin/env bash
echo "xcrun $*" >> "$CALLS"
if [[ "$1 $2" == "simctl bootstatus" ]]; then
  [[ " ${BOOT_FAILS:-} " != *" $3 "* ]] || exit 3
elif [[ "$1" == xcresulttool ]]; then
  while [[ $# -gt 1 && "$1" != --output-path ]]; do shift; done
  echo '[]' > "$2/manifest.json"
fi
STUB
# shellcheck disable=SC2016 # the stub expands them
printf '#!/bin/sh\necho "xcodebuild $*" >> "$CALLS"\n' > "$work/bin/xcodebuild"
printf '#!/bin/sh\nexit 1\n' > "$work/bin/jupyter"
# `ganymede serve`: writes the info file the script waits for, then idles.
cat > "$work/bin/ganymede" <<'STUB'
#!/bin/sh
echo '{"port": 1}' > "$JUPYTER_RUNTIME_DIR/jpserver-$$.json"
exec sleep 60 > /dev/null 2>&1
STUB
chmod +x "$work/bin/"*

export PATH="$work/bin:$PATH" HOME="$work/home" CALLS="$work/calls" \
  DERIVED_DATA="$work/derived" UITEST_RESULT_DIR="$work/results" \
  UITEST_GAN_CLI="$work/bin/ganymede" IPAD_UDID=PAD IPHONE_UDID=PHONE
unset UITEST_ONLY UITEST_ITERATIONS SCREENSHOT_PLATFORM CI

fails=0
# run_case NAME "UDIDs that fail to boot" EXPECTED_STATUS COMMAND...
# then `ran UDID` says whether xcodebuild ran on it.
run_case() {
  local name=$1 broken=$2 want=$3 status=0
  shift 3
  : > "$CALLS"
  BOOT_FAILS=$broken "$@" > "$work/out" 2>&1 || status=$?
  if [[ "$status" == "$want" ]]; then
    echo "ok   $name"
  else
    echo "FAIL $name: status $status, want $want"
    cat "$work/out" "$CALLS"
    fails=$((fails + 1))
  fi
}
# shellcheck disable=SC2329 # run through expect
ran() { grep -q "^xcodebuild .*id=$1 " "$CALLS"; }
# expect NAME COMMAND...
expect() {
  local name=$1
  shift
  if "$@"; then
    echo "ok   $name"
  else
    echo "FAIL $name"
    cat "$work/out" "$CALLS"
    fails=$((fails + 1))
  fi
}
# shellcheck disable=SC2329 # run through expect
not() { ! "$@"; }

uitests="$here/run-uitests.sh"
shots="$here/capture-screenshots.sh"

run_case "uitests: a booted simulator passes" "" 0 "$uitests" ipad
expect "and its tests ran" ran PAD
run_case "uitests: a failed boot fails the run" PAD 3 "$uitests" ipad
expect "without running tests" not ran PAD
run_case "uitests: ios fails when one fails to boot" PAD 1 "$uitests" ios
expect "and still tests the other" ran PHONE

run_case "screenshots: a booted simulator passes" "" 0 env SCREENSHOT_PLATFORM=ipad "$shots" "$work/shots"
expect "and its tests ran" ran PAD
run_case "screenshots: a failed boot fails the run" PAD 3 env SCREENSHOT_PLATFORM=ipad "$shots" "$work/shots"
expect "without running tests" not ran PAD
run_case "screenshots: an iPhone that fails to boot fails ios" PHONE 3 env SCREENSHOT_PLATFORM=ios "$shots" "$work/shots"

exit $((fails > 0))
