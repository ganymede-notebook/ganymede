#!/usr/bin/env bash
# Tests scripts/last-nightly.sh with a stub `gh` on PATH that runs the real
# jq filter over a scripted answer (#1402). Needs jq.
#
# Usage: scripts/test-last-nightly.sh
set -euo pipefail

here=$(cd "$(dirname "$0")" && pwd)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
mkdir "$work/bin"
cat > "$work/bin/gh" <<'STUB'
#!/usr/bin/env bash
echo "$2" > "$CALL"
if [[ -n "${GH_FAILS:-}" ]]; then
  # Like the real one: the error's body goes to stdout.
  echo '{"message":"Not Found","status":"404"}'
  echo "gh: Not Found (HTTP 404)" >&2
  exit 1
fi
jq -r "$4" <<< "$ANSWER"
STUB
chmod +x "$work/bin/gh"

fails=0
# run_case NAME ANSWER GH_FAILS EXPECTED_STDOUT
run_case() {
  local name=$1 out status=0
  out=$(PATH="$work/bin:$PATH" CALL="$work/call" ANSWER=$2 GH_FAILS=$3 GITHUB_REPOSITORY=o/r \
    "$here/last-nightly.sh" release.yml 2> /dev/null) || status=$?
  if [[ $status == 0 && "$out" == "$4" ]]; then
    echo "ok: $name"
  else
    echo "FAIL: $name (exit $status, got '$out', expected '$4')"
    fails=$((fails + 1))
  fi
}

run_case "the last run's commit" '{"workflow_runs":[{"head_sha":"abc123"}]}' '' abc123
want='repos/o/r/actions/workflows/release.yml/runs?branch=main&event=schedule&status=success&per_page=1'
if [[ "$(cat "$work/call")" == "$want" ]]; then
  echo "ok: asks for successful scheduled runs on main"
else
  echo "FAIL: asked for $(cat "$work/call")"
  fails=$((fails + 1))
fi
run_case "no run yet" '{"workflow_runs":[]}' '' ''
run_case "GitHub can't be asked" '' 1 ''
exit "$((fails > 0))"
