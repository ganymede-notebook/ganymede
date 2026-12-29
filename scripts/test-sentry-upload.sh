#!/usr/bin/env bash
# Tests scripts/sentry-upload.sh, scripts/cli-debug-files.sh, and the apps'
# upload scripts (#1493), with a stub `npx` on PATH that records its
# arguments and fails or hangs when told to, and stubs of `dwarfdump` and
# `sleep`. Uploads nothing.
# Needs gcc and readelf.
#
# Usage: scripts/test-sentry-upload.sh
set -euo pipefail

here=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$here/.." && pwd)
for tool in gcc readelf; do
  command -v "$tool" > /dev/null || { echo "FAIL: $tool is missing"; exit 1; }
done
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
mkdir "$work/bin"
# FAILS: how many calls fail, from the first. FAIL_ON: calls with this
# argument fail. DIE: calls end by a signal. HANG: calls wait on a child of
# their own, which ignores TERM, and record its process ID.
cat > "$work/bin/npx" <<'STUB'
#!/usr/bin/env bash
echo call >> "$CALLS"
printf '%s\n' "$@" >> "$ARGS"
echo "${SENTRY_ORG:-}/${SENTRY_PROJECT:-}" >> "$ENVS"
[[ -z "${DIE:-}" ]] || kill -KILL $$
if [[ -n "${HANG:-}" ]]; then
  (trap '' TERM; exec sleep 60) &
  echo $! >> "$PIDS"
  wait
fi
[[ $(wc -l < "$CALLS") -gt ${FAILS:-0} ]] || exit 1
for a in "$@"; do [[ $a != "${FAIL_ON:-}" ]] || exit 1; done
STUB
cat > "$work/bin/dwarfdump" <<'STUB'
#!/usr/bin/env bash
printf '%s\n' "${LINES_OUT:-}"
STUB
mkdir "$work/sleep"
cat > "$work/sleep/sleep" <<'STUB'
#!/usr/bin/env bash
echo "$1" >> "$SLEEPS"
STUB
chmod +x "$work/bin/npx" "$work/bin/dwarfdump" "$work/sleep/sleep"
export PATH="$work/bin:$PATH" CALLS="$work/calls" ARGS="$work/args" SENTRY_RETRY_DELAY=0
export ENVS="$work/envs" PIDS="$work/pids" SLEEPS="$work/sleeps"
unset SENTRY_AUTH_TOKEN SENTRY_ORG SENTRY_PROJECT SENTRY_UPLOAD_TIMEOUT

fails=0
# run COMMAND...: sets status, out and calls (how often npx ran).
run() {
  : > "$CALLS"
  : > "$ARGS"
  : > "$ENVS"
  : > "$PIDS"
  : > "$SLEEPS"
  status=0
  out=$("$@" 2>&1) || status=$?
  calls=$(($(wc -l < "$CALLS")))
}
# check NAME CONDITION...
check() {
  local name=$1
  shift
  if "$@"; then
    echo "ok: $name"
  else
    echo "FAIL: $name (exit $status, $calls calls). Output:"
    echo "$out"
    fails=$((fails + 1))
  fi
}
# check calls these through its arguments.
# shellcheck disable=SC2329
warnings() { grep -c '^::warning' <<< "$out" || true; }
# The run passed, npx ran $1 times, and there are $2 warnings.
# shellcheck disable=SC2329
passed() { [[ $status == 0 && $calls == "$1" && $(warnings) == "$2" ]]; }
# shellcheck disable=SC2329
failed_naming() { [[ $status != 0 && "$out" == *"$1"* ]]; }

upload="$here/sentry-upload.sh"
run "$upload" "These files" debug-files upload "a file" b
want=$(printf '%s\n' --yes @sentry/cli@3.8.2 debug-files upload "a file" b)
check "first try works: one call, no warning" passed 1 0
check "arguments pass through" test "$(cat "$ARGS")" = "$want"
FAILS=1 run "$upload" "These files" debug-files upload a
check "fails once, then works: two calls, no warning" passed 2 0
FAILS=2 run "$upload" "These files" debug-files upload a
check "fails twice: two calls, exit 0, one warning" passed 2 1
check "the warning names the upload" grep -q '^::warning title=Sentry upload failed::These files: ' <<< "$out"

DIE=1 run "$upload" "These files" debug-files upload a
check "an upload ended by a signal is a failure" passed 2 1
run "$upload" "These files"
check "one argument is a usage error" test "$status:$calls" = "2:0"
FAILS=1 SENTRY_RETRY_DELAY=7 PATH="$work/sleep:$PATH" run "$upload" "These files" debug-files upload a
check "waits SENTRY_RETRY_DELAY before the retry" test "$(cat "$SLEEPS")" = 7
FAILS=1 PATH="$work/sleep:$PATH" run env -u SENTRY_RETRY_DELAY "$upload" "These files" debug-files upload a
check "waits 15 seconds by default" test "$(cat "$SLEEPS")" = 15

# A stub perl that records the time limit it is given, after -e and the code.
mkdir "$work/perl"
cat > "$work/perl/perl" <<'STUB'
#!/usr/bin/env bash
echo "$3" > "$LIMIT"
STUB
chmod +x "$work/perl/perl"
LIMIT="$work/limit" PATH="$work/perl:$PATH" run "$upload" "These files" debug-files upload a
check "an attempt has 240 seconds by default" test "$(cat "$work/limit")" = 240

# No process the stub started is still running (a zombie has ended).
# shellcheck disable=SC2329
none_left() {
  local pid
  [[ -s "$PIDS" ]] || return 1
  while IFS= read -r pid; do
    [[ $(ps -o stat= -p "$pid" || true) == @(|Z*) ]] || return 1
  done < "$PIDS"
}
start=$SECONDS
HANG=1 SENTRY_UPLOAD_TIMEOUT=1 run "$upload" "These files" debug-files upload a
took=$((SECONDS - start))
check "hangs: two attempts, exit 0, one warning" passed 2 1
check "hangs: says why" grep -q 'took more than 1 seconds' <<< "$out"
check "hangs: done in a few seconds (took $took)" test "$took" -lt 20
check "hangs: no process left" none_left

# interrupt SIGNAL: sends it to the script alone, during an attempt. perl
# gives INT back its default, which a background job starts without.
interrupt() {
  : > "$CALLS"
  : > "$PIDS"
  HANG=1 perl -e '$SIG{INT} = "DEFAULT"; exec @ARGV' "$upload" x y > "$work/out" 2>&1 &
  local script=$!
  for _ in {1..100}; do
    [[ -s "$PIDS" ]] && break
    sleep 0.1
  done
  start=$SECONDS
  kill "-$1" "$script"
  status=0
  wait "$script" || status=$?
  took=$((SECONDS - start))
  out=$(cat "$work/out")
  calls=$(($(wc -l < "$CALLS")))
}
for signal in INT:130 TERM:143; do
  interrupt "${signal%:*}"
  check "${signal%:*}: the script stops, without a retry" test "$status:$calls" = "${signal#*:}:1"
  check "${signal%:*}: no process left" none_left
  check "${signal%:*}: stops at once (took $took)" test "$took" -lt 20
done

debug="$here/cli-debug-files.sh"
# build NAME SOURCE FLAGS...: a binary called ganymede in $work/NAME, from a
# file at the relative path SOURCE, as cargo gives rustc.
build() {
  local dir="$work/$1" source=$2
  shift 2
  mkdir -p "$dir/$(dirname "$source")"
  echo 'int main(void) { return 0; }' > "$dir/$source"
  (cd "$dir" && gcc "$@" "$source" -o ganymede)
}
ours=crates/ganymede-cli/src/main.c
for version in 4 5; do
  build "dwarf$version" "$ours" -g "-gdwarf-$version"
  run "$debug" x86_64-unknown-linux-gnu "$work/dwarf$version"
  check "Linux, DWARF $version line tables pass" test "$status:$out" = "0:$work/dwarf$version/ganymede"
done
build no-tables "$ours"
run "$debug" x86_64-unknown-linux-gnu "$work/no-tables"
check "Linux, no line tables fail" failed_naming "no line tables"
build other-crate crates/ganymede-core/src/main.c -g
run "$debug" aarch64-unknown-linux-gnu "$work/other-crate"
check "Linux, only another crate's line tables fail" failed_naming "no line tables"
run "$debug" x86_64-unknown-linux-gnu "$work/nothing"
check "Linux, missing binary fails" failed_naming "::error::no $work/nothing/ganymede"

apple="$work/apple"
mkdir -p "$apple/ganymede.dSYM"
touch "$apple/ganymede"
listed=$(printf '%s\n' "$apple/ganymede" "$apple/ganymede.dSYM")
LINES_OUT='include_directories[  1] = "crates/ganymede-cli/src"' run "$debug" aarch64-apple-darwin "$apple"
check "Apple, DWARF 4 line tables pass" test "$status:$out" = "0:$listed"
LINES_OUT='           name: "/w/crates/ganymede-cli/src/main.rs"' run "$debug" x86_64-apple-darwin "$apple"
check "Apple, DWARF 5 line tables pass" test "$status:$out" = "0:$listed"
LINES_OUT='include_directories[  1] = "crates/ganymede-core/src"' run "$debug" aarch64-apple-darwin "$apple"
check "Apple, no line tables fail" failed_naming "no line tables"
rmdir "$apple/ganymede.dSYM"
run "$debug" aarch64-apple-darwin "$apple"
check "Apple, missing dSYM fails" failed_naming "no $apple/ganymede.dSYM"
mkdir "$apple/ganymede.dSYM"
rm "$apple/ganymede"
run "$debug" aarch64-apple-darwin "$apple"
check "Apple, missing binary fails" failed_naming "::error::no $apple/ganymede"

windows="$work/windows"
mkdir "$windows"
touch "$windows/ganymede.exe" "$windows/ganymede.pdb"
run "$debug" x86_64-pc-windows-msvc "$windows"
check "Windows, both files pass" test "$status:$out" = "0:$(printf '%s\n' "$windows/ganymede.exe" "$windows/ganymede.pdb")"
rm "$windows/ganymede.pdb"
run "$debug" x86_64-pc-windows-msvc "$windows"
check "Windows, missing pdb fails" failed_naming "no $windows/ganymede.pdb"
touch "$windows/ganymede.pdb"
rm "$windows/ganymede.exe"
run "$debug" x86_64-pc-windows-msvc "$windows"
check "Windows, missing exe fails" failed_naming "no $windows/ganymede.exe"

dsyms="$root/apps/apple/scripts/sentry-dsyms.sh"
app_dsym="$work/a.xcarchive/dSYMs/Ganymede.app.dSYM"
mkdir -p "$app_dsym"
# Run from elsewhere: the script finds sentry-upload.sh by its own path.
cd "$work"
SENTRY_AUTH_TOKEN=t LINES_OUT='name: "ganymede-ffi/src/lib.rs"' run "$dsyms" "$work/a.xcarchive"
want=$(printf '%s\n' --yes @sentry/cli@3.8.2 debug-files upload \
  --org lockney-technologies --project ganymede-apple "$work/a.xcarchive/dSYMs")
check "dSYMs: the upload's arguments" test "$(cat "$ARGS")" = "$want"
SENTRY_AUTH_TOKEN=t LINES_OUT='name: "ganymede-ffi/src/lib.rs"' FAILS=2 run "$dsyms" "$work/a.xcarchive"
check "dSYMs, Sentry down: exit 0 and a warning" passed 2 1
rmdir "$app_dsym"
SENTRY_AUTH_TOKEN=t run "$dsyms" "$work/a.xcarchive"
check "dSYMs, an empty dSYMs directory fails" failed_naming "no $app_dsym"
mkdir "$work/a.xcarchive/dSYMs/GanymedeWidgets.appex.dSYM"
SENTRY_AUTH_TOKEN=t run "$dsyms" "$work/a.xcarchive"
check "dSYMs, only an extension's dSYM fails" failed_naming "no $app_dsym"
rmdir "$work/a.xcarchive/dSYMs/GanymedeWidgets.appex.dSYM"
rmdir "$work/a.xcarchive/dSYMs"
SENTRY_AUTH_TOKEN=t run "$dsyms" "$work/a.xcarchive"
check "dSYMs, no dSYMs directory fails" failed_naming "no $work/a.xcarchive/dSYMs"

maps="$root/apps/web/scripts/sentry-sourcemaps.sh"
site() {
  mkdir -p "$work/dist/assets"
  touch "$work/dist/assets/a.js" "$work/dist/assets/a.js.map"
}
site
SENTRY_AUTH_TOKEN=t FAIL_ON=upload run "$maps" "$work/dist"
# inject, then two tries to upload.
check "source maps, upload fails: exit 0 and a warning" passed 3 1
want=$(
  cli=(--yes @sentry/cli@3.8.2 sourcemaps)
  printf '%s\n' "${cli[@]}" inject "$work/dist/assets"
  for _ in 1 2; do printf '%s\n' "${cli[@]}" upload "$work/dist/assets"; done
)
check "source maps: the arguments" test "$(cat "$ARGS")" = "$want"
check "source maps, upload fails: no map left" test ! -e "$work/dist/assets/a.js.map"
want=$(printf '%s\n' lockney-technologies/ganymede-web{,,})
check "source maps: the organization and project" test "$(cat "$ENVS")" = "$want"
site
SENTRY_AUTH_TOKEN=t FAIL_ON=inject run "$maps" "$work/dist"
check "source maps, inject fails: the script fails" test "$status:$calls" = "1:1"
exit "$((fails > 0))"
