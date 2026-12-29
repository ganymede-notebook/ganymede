#!/usr/bin/env bash
# Uploads an archive's dSYMs to Sentry's ganymede-apple project (#318),
# so crash reports show Swift and Rust functions, files and lines. The
# app's dSYM carries ganymede-ffi's line tables: its build-xcframework.sh
# keeps them in the static library (ganymede-notebook/ganymede#389).
#   apps/apple/scripts/sentry-dsyms.sh apps/apple/build/Ganymede.xcarchive
# Without SENTRY_AUTH_TOKEN (a fork, a local build) it uploads nothing.
# An error from Sentry only warns (scripts/sentry-upload.sh).
set -euo pipefail
root=$(cd "$(dirname "$0")/../../.." && pwd)
archive=${1:?usage: sentry-dsyms.sh <xcarchive>}
dsyms="$archive/dSYMs"
[ -d "$dsyms" ] || { echo "error: no $dsyms" >&2; exit 1; }
# A Release archive always has the app's (dwarf-with-dsym).
compgen -G "$dsyms/*.dSYM" >/dev/null || { echo "error: no *.dSYM in $dsyms" >&2; exit 1; }

# Warn, not fail: a release without Rust lines still ships. grep -c, not
# -q: it reads to the end, so dwarfdump gets no SIGPIPE under pipefail.
# In DWARF 4, which rustc writes for Apple, dwarfdump prints a file's
# directory and its name on lines of their own; in DWARF 5 the name can hold
# the whole path. This takes either (test-sentry-dsyms.sh).
app_dsym="$dsyms/Ganymede.app.dSYM"
if [ -d "$app_dsym" ] && ! dwarfdump --debug-line "$app_dsym" 2>/dev/null |
  grep -cE '(include_directories\[ *[0-9]+\] =|name:) "([^"]*/)?ganymede-ffi/src["/]' >/dev/null; then
  echo "::warning::$app_dsym has no line tables for ganymede-ffi; Rust frames will show without files and lines"
fi

if [ -z "${SENTRY_AUTH_TOKEN:-}" ]; then
  echo "SENTRY_AUTH_TOKEN isn't set: not uploading dSYMs." >&2
  exit 0
fi
"$root/scripts/sentry-upload.sh" "The app's dSYMs" debug-files upload \
  --org "${SENTRY_ORG:-lockney-technologies}" --project "${SENTRY_PROJECT:-ganymede-apple}" \
  "$dsyms"
