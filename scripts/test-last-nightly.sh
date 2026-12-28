#!/usr/bin/env bash
# Tests scripts/last-nightly.sh with a stub `gh` on PATH that runs the real
# jq filters over scripted answers (#1402). Needs jq.
#
# Usage: scripts/test-last-nightly.sh
set -euo pipefail

here=$(cd "$(dirname "$0")" && pwd)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
mkdir "$work/bin"
cat > "$work/bin/gh" <<'STUB'
#!/usr/bin/env bash
echo "$2" >> "$CALLS"
case $2 in
  *event=schedule*status=success*) kind=last answer=$LAST ;;
  *event=schedule*) kind=nights answer=$NIGHTS ;;
  *event=workflow_dispatch*) kind=manual answer=$MANUAL ;;
esac
case $FAILS in
  # Like the real one: the error's body goes to stdout.
  "$kind") echo '{"message":"Not Found","status":"404"}' && exit 1 ;;
  # And without a connection there is none.
  "$kind offline") exit 1 ;;
esac
jq -r "$4" <<< "{\"workflow_runs\":[$answer]}"
STUB
chmod +x "$work/bin/gh"

fails=0
last='{"head_sha":"aaa","created_at":"2026-01-02T10:07:00Z"}'
# run_case NAME EXPECTED_STDOUT [VARIABLE=VALUE...]: LAST is the last
# successful night, NIGHTS and MANUAL the runs since. The current run is 7.
run_case() {
  local name=$1 want=$2 out status=0
  shift 2
  : > "$work/calls"
  out=$(env PATH="$work/bin:$PATH" CALLS="$work/calls" GITHUB_REPOSITORY=o/r GITHUB_RUN_ID=7 \
    LAST="$last" NIGHTS='' MANUAL='' FAILS='' "$@" \
    "$here/last-nightly.sh" release.yml 2> /dev/null) || status=$?
  if [[ $status == 0 && "$out" == "$want" ]]; then
    echo "ok: $name"
  else
    echo "FAIL: $name (exit $status, got '$out', expected '$want')"
    fails=$((fails + 1))
  fi
}

run_case "the last nightly run's commit" aaa
runs='repos/o/r/actions/workflows/release.yml/runs?branch=main'
since='created=%3E2026-01-02T10:07:00Z&per_page=100'
want="$runs&event=schedule&status=success&per_page=1
$runs&event=schedule&$since
$runs&event=workflow_dispatch&$since"
if [[ "$(cat "$work/calls")" == "$want" ]]; then
  echo "ok: asks for the last successful night, and for later nights and manual runs"
else
  echo "FAIL: asked for $(cat "$work/calls")"
  fails=$((fails + 1))
fi
run_case "no nightly run yet" '' LAST=
run_case "the current run doesn't count" aaa NIGHTS='{"id":7,"head_sha":"bbb"}'
run_case "a manual run at the same commit" aaa MANUAL='{"id":5,"head_sha":"aaa"}'
# Built, then reverted: main equals the last night's commit again, and only a
# build takes the reverted one off `main-build`.
run_case "a manual run at another commit" '' MANUAL='{"id":5,"head_sha":"bbb"}'
run_case "a manual run at another commit before the newest" '' \
  MANUAL='{"id":6,"head_sha":"aaa"},{"id":5,"head_sha":"bbb"}'
run_case "a failed night at another commit" '' \
  NIGHTS='{"id":7,"head_sha":"aaa"},{"id":5,"head_sha":"bbb"}'
run_case "GitHub can't be asked" '' FAILS=last
run_case "GitHub can't be asked about later nights" '' FAILS=nights
run_case "GitHub can't be asked about manual runs" '' FAILS=manual
run_case "no connection for the manual runs" '' FAILS='manual offline'
run_case "no connection for the later nights" '' FAILS='nights offline'
exit "$((fails > 0))"
