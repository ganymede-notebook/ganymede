#!/bin/sh
# Whether a pull request needs the build and test jobs in ci.yml (#418).
# Prints `code=true|false`, `ffi=true|false`, `deps=true|false`,
# `macos=true|false` and `workflows=true|false`, for $GITHUB_OUTPUT.
#
# On a pull request, actions/checkout checks out the merge commit, so
# HEAD^1 is the base and `git diff HEAD^1 HEAD` is what the PR changes.
# On a push to main the base is the commit main was at before the push
# (BASE_SHA, github.event.before), or HEAD^1 without it (#458), so a
# docs-only merge doesn't run everything either. Docs, the site,
# Markdown and examples/ can't change what the jobs test (pages.yml
# builds the site), except docs/reference.md and docs/mcp-tools.md,
# which ganymede-cli's and ganymede-server's tests read, and neither
# can spikes/, which no crate depends on, or apps/ and its workflow,
# which apps.yml tests (#1187), except scripts/apps-ci-changes.sh and
# the apps' Sentry upload scripts, which ci.yml lints and tests, and
# apps/apple/scripts/release-app.sh, which a test there reads;
# site/install.sh can, and anything not listed counts as code. The
# schedule and manual runs run everything, and so does a push whose
# base can't be found or diffed. cliff.toml and apps/web/cliff.toml count
# as code too: the install-script job tests their rules.
#
# ffi is whether the change can affect ganymede-ffi's build, which the
# macOS ffi cell (the XCFramework) needs (#457): false when only code
# outside its dependency tree changed. ganymede-cli and ganymede-engine
# aren't in that tree; ci.yml's ffi job fails if either joins it.
#
# deps is whether the change can change the Rust dependency graph
# (Cargo.lock, a Cargo.toml, deny.toml), which is when a pull request
# checks RustSec advisories (#737): an advisory published since main
# last passed then fails the PR that changed dependencies, not an
# unrelated one. Every other event checks them regardless.
#
# macos is whether the macOS cells of the e2e and workstation jobs run:
# false on every pull request, true for every other event (#841, #1117).
# Pull requests waited 15 to 40 minutes for a macOS runner, so those
# cells report from an ubuntu runner with every step skipped under the
# same check names, and a push to main, the weekly run and manual runs
# test macOS. To test a branch on macOS before it merges, run the
# workflow on it by hand. The macOS ffi cell keeps its own `ffi` filter.
#
# workflows is whether the change touches a workflow or composite
# action (.github/workflows/*, .github/actions/*), which ci.yml's
# actionlint job lints (#1199), or that job's settings or own scripts. Every
# workflow counts, including the scheduled and manual ones, which
# never run on a pull request themselves.
set -eu

everything() {
  echo code=true
  echo ffi=true
  echo deps=true
  echo macos=true
  echo workflows=true
  exit 0
}

case ${GITHUB_EVENT_NAME:-} in
  pull_request) base=HEAD^1 ;;
  push)
    base=${BASE_SHA:-HEAD^1}
    case $base in *[!0]*) ;; *) everything ;; esac
    if ! git cat-file -e "$base^{commit}" 2> /dev/null; then
      git fetch -q --no-tags --depth=1 origin "$base" 2> /dev/null || everything
    fi
    ;;
  *) everything ;;
esac

files=$(git diff --no-renames --name-only "$base" HEAD) || everything
code=false
ffi=false
deps=false
macos=false
workflows=false
while IFS= read -r f; do
  [ -n "$f" ] || continue
  case $f in
    Cargo.lock | e2e/wasm-smoke/Cargo.lock | Cargo.toml | */Cargo.toml | deny.toml) deps=true ;;
  esac
  case $f in
    .github/workflows/* | .github/actions/* | .github/actionlint.yaml) workflows=true ;;
    # The job's own script and its test (#1203).
    scripts/lint-composite-actions.sh | scripts/test-lint-composite-actions.sh) workflows=true ;;
    scripts/check-workflows.mjs | scripts/check-workflows.test.mjs) workflows=true ;;
  esac
  case $f in
    site/install.sh) code=true ;;
    # Its command flags are checked against the CLI (ganymede-cli's
    # reference.rs).
    docs/reference.md) code=true ;;
    # Generated from the MCP tools and checked by ganymede-server's
    # tests (src/mcp/reference.rs).
    docs/mcp-tools.md) code=true ;;
    # The changelog rules, which scripts/test-changelog.sh checks.
    cliff.toml | apps/web/cliff.toml) code=true ;;
    # Compiled into ganymede-server (and so ganymede-ffi) as the skills
    # it serves over MCP, so before the `*.md` arm.
    plugins/ganymede-journal/skills/*) code=true ffi=true ;;
    # Read by scripts/release-notes.test.mjs, so before the `*.md` arm.
    scripts/release-notes-prompt.md | scripts/testdata/release-notes-sample.md) code=true ;;
    # A release's saved notes, which the same test checks.
    release-notes/*) code=true ;;
    *.md | docs/* | site/* | LICENSE) ;;
    # Example notebooks and their data scripts, which the site renders.
    examples/*) ;;
    # Spikes with their own workspace and workflow (v8-spike.yml, #646).
    spikes/* | .github/workflows/v8-spike.yml) ;;
    # The apps' nightly, weekly and main-build workflows (#1191): they run
    # on a schedule or by hand, never as PR checks.
    .github/workflows/apple-*.yml | .github/workflows/web-*.yml) ;;
    # The apps (web, Apple) build in apps.yml, which scripts/apps-ci-changes.sh
    # filters (#1187); none of it is Rust, and the Rust jobs don't read it.
    # The filter is a script ci.yml's install-script job lints and tests, so
    # it is code.
    scripts/apps-ci-changes.sh) code=true ;;
    # The python-client job runs the apps' wheel builder (#1096).
    apps/web/scripts/python-client-wheel.ts) code=true ;;
    # And checks its list of device methods against this one (#1097).
    apps/web/packages/device/src/support.ts) code=true ;;
    # ci.yml's install-script job lints and tests these (#1493).
    apps/apple/scripts/sentry-dsyms.sh | apps/web/scripts/sentry-sourcemaps.sh) code=true ;;
    # Its call of release-notes.mjs is run by scripts/release-notes.test.mjs.
    apps/apple/scripts/release-app.sh) code=true ;;
    apps/* | .github/workflows/apps.yml | .github/actions/* | .github/actionlint.yaml) ;;
    crates/ganymede-cli/* | crates/ganymede-engine/*) code=true ;;
    # e2e/ is read by ganymede-cli's tests and validation/ is the
    # workstation job's Playwright and nb-cli tests.
    e2e/* | validation/*) code=true ;;
    # The Python client: its own job (python-client) and the conformance
    # tests in e2e. Nothing of it is in ganymede-ffi; the apps bundle it,
    # which apps-ci-changes.sh covers.
    clients/*) code=true ;;
    # Run by Linux jobs only (the plugin and image jobs).
    evals/* | plugins/* | container/*) code=true ;;
    scripts/build-xcframework.sh | scripts/ffi-smoke.sh) code=true ffi=true ;;
    .github/workflows/ci.yml) code=true ffi=true ;;
    scripts/* | .github/*) code=true ;;
    *) code=true ffi=true ;;
  esac
done <<EOF2
$files
EOF2

# Pull requests never run the macOS e2e and workstation cells; every
# other event does (#1117).
[ "${GITHUB_EVENT_NAME:-}" = pull_request ] || macos=true

echo "code=$code"
echo "ffi=$ffi"
echo "deps=$deps"
echo "macos=$macos"
echo "workflows=$workflows"
