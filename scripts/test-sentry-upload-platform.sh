#!/usr/bin/env bash
# Tries scripts/sentry-upload.sh on the system it runs on (#1493). The script
# turns its own failures into warnings, so a break on one system would
# otherwise only show as missing debug files. Runs the real sentry-cli's
# --version, then a hung upload. Uploads nothing.
# Needs bash (3.2 will do), perl, node and npx: Linux, macOS, Git Bash.
#
# Usage: scripts/test-sentry-upload-platform.sh
set -euo pipefail

here=$(cd "$(dirname "$0")" && pwd)
upload="$here/sentry-upload.sh"
unset SENTRY_AUTH_TOKEN SENTRY_UPLOAD_TIMEOUT
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

fail() {
  echo "FAIL: $1. Exit $status, output:"
  echo "$out"
  exit 1
}

status=0
out=$("$upload" "The version check" --version 2>&1) || status=$?
[[ $status == 0 ]] || fail "the real CLI: the script failed"
grep -q '^sentry-cli [0-9]' <<< "$out" || fail "the real CLI: no version"
! grep -q '::warning' <<< "$out" || fail "the real CLI: a warning"
echo "ok: the real CLI runs"

# The stub npx starts a node that never ends, a native process on Windows as
# sentry-cli is. It gives up after 60 s, so that a survivor fails this test
# and can't hang the job. It runs in $work and uses relative paths, which
# mean the same to Git Bash and to node.
mkdir "$work/bin"
cat > "$work/bin/npx" <<'STUB'
#!/usr/bin/env bash
cd "$WORK"
node child.js &
wait
STUB
chmod +x "$work/bin/npx"
cat > "$work/child.js" <<'STUB'
require('node:fs').appendFileSync('pids', `${process.pid}\n`)
setTimeout(() => process.exit(1), 60000)
STUB
# Fails unless there was a child in each attempt and both are gone.
cat > "$work/gone.js" <<'STUB'
const pids = require('node:fs').readFileSync('pids', 'utf8').trim().split('\n').map(Number)
const running = (pid) => {
  try {
    return process.kill(pid, 0)
  } catch (e) {
    return e.code !== 'ESRCH'
  }
}
const check = (tries) => {
  const left = pids.filter(running)
  if (left.length && tries) return setTimeout(check, 100, tries - 1)
  if (left.length || pids.length !== 2) {
    console.log(`children: ${pids.join(' ')}; still running: ${left.join(' ') || 'none'}`)
    process.exit(1)
  }
}
check(50)
STUB

start=$SECONDS
status=0
# Command substitution reads to the end of the output, so it waits for any
# process that still holds it open.
out=$(WORK="$work" PATH="$work/bin:$PATH" SENTRY_UPLOAD_TIMEOUT=3 SENTRY_RETRY_DELAY=0 \
  "$upload" "The hung upload" debug-files upload x 2>&1) || status=$?
took=$((SECONDS - start))
[[ $status == 0 ]] || fail "a hung upload: the script failed"
[[ $(grep -c '^::warning' <<< "$out" || true) == 1 ]] || fail "a hung upload: not one warning"
[[ $took -lt 40 ]] || fail "a hung upload: took $took s, so a process outlived its attempt"
(cd "$work" && node gone.js) || fail "a hung upload: its processes"
echo "ok: a hung upload is stopped, with its processes ($took s)"
