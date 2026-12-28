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
  *event=schedule*) kind=nightly answer=$NIGHTLY ;;
  *event=workflow_dispatch*) kind=manual answer=$MANUAL ;;
esac
if [[ "$FAILS" == "$kind" ]]; then
  # Like the real one: the error's body goes to stdout.
  echo '{"message":"Not Found","status":"404"}'
  echo "gh: Not Found (HTTP 404)" >&2
  exit 1
fi
jq -r "$4" <<< "$answer"
STUB
chmod +x "$work/bin/gh"

fails=0
none='{"workflow_runs":[]}'
night='{"workflow_runs":[{"head_sha":"aaa","created_at":"2026-01-02T10:07:00Z"}]}'
# run_case NAME EXPECTED_STDOUT NIGHTLY MANUAL [FAILS]
run_case() {
  local name=$1 out status=0
  : > "$work/calls"
  out=$(PATH="$work/bin:$PATH" CALLS="$work/calls" NIGHTLY=$3 MANUAL=$4 FAILS=${5:-} \
    GITHUB_REPOSITORY=o/r "$here/last-nightly.sh" release.yml 2> /dev/null) || status=$?
  if [[ $status == 0 && "$out" == "$2" ]]; then
    echo "ok: $name"
  else
    echo "FAIL: $name (exit $status, got '$out', expected '$2')"
    fails=$((fails + 1))
  fi
}

run_case "the last nightly run's commit" aaa "$night" "$none"
runs='repos/o/r/actions/workflows/release.yml/runs?branch=main'
want="$runs&event=schedule&status=success&per_page=1
$runs&event=workflow_dispatch&created=%3E2026-01-02T10:07:00Z&per_page=100"
if [[ "$(cat "$work/calls")" == "$want" ]]; then
  echo "ok: asks for successful nightly runs, and for manual ones since"
else
  echo "FAIL: asked for $(cat "$work/calls")"
  fails=$((fails + 1))
fi
run_case "no nightly run yet" '' "$none" "$none"
run_case "a manual run at the same commit" aaa "$night" '{"workflow_runs":[{"head_sha":"aaa"}]}'
# Built by hand, then reverted: main equals the nightly's commit again, and
# only a build takes the reverted one off `main-build`.
run_case "a manual run at another commit" '' "$night" '{"workflow_runs":[{"head_sha":"bbb"}]}'
run_case "a manual run at another commit before the newest" '' "$night" \
  '{"workflow_runs":[{"head_sha":"aaa"},{"head_sha":"bbb"}]}'
run_case "GitHub can't be asked" '' "$night" "$none" nightly
run_case "GitHub can't be asked about manual runs" '' "$night" "$none" manual
exit "$((fails > 0))"
