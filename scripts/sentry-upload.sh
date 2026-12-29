#!/usr/bin/env bash
# Runs a `sentry-cli` upload of debug files or source maps. Sentry having a
# bad moment must not stop a release (#1493), so a failure is tried once
# more after ${SENTRY_RETRY_DELAY:-15} seconds, and a second one leaves a
# warning on the run and exits 0.
#   scripts/sentry-upload.sh <what> <sentry-cli arguments...>
# <what> names the upload in the warning.
# This turns every error into a warning, so callers check their inputs
# first: a missing file or missing debug info must still fail the build.
# The CLI's version for uploads is pinned here.
set -euo pipefail
[ $# -ge 2 ] || { echo "usage: sentry-upload.sh <what> <sentry-cli arguments...>" >&2; exit 2; }
what=$1
shift

upload() { npx --yes @sentry/cli@3.8.2 "$@"; }

if upload "$@"; then exit 0; fi
echo "The upload to Sentry failed; trying once more." >&2
sleep "${SENTRY_RETRY_DELAY:-15}"
if upload "$@"; then exit 0; fi
echo "::warning title=Sentry upload failed::$what: the upload to Sentry failed twice, so crash reports from this build may show no functions or lines."
