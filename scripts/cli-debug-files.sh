#!/usr/bin/env bash
# Prints the files of a release build of the `ganymede` CLI to upload to
# Sentry, one path per line, and fails naming what is missing: the binary,
# or the debug info that gives crash reports their functions and lines.
# release.yml runs it on every build, pull requests included.
#   scripts/cli-debug-files.sh <target> <release directory>
set -euo pipefail
target=${1:?usage: cli-debug-files.sh <target> <release directory>}
dir=${2:?usage: cli-debug-files.sh <target> <release directory>}

fail() {
  echo "::error::$*" >&2
  exit 1
}
need() { [ -e "$1" ] || fail "no $1"; }

# The check is for line tables of ganymede-cli's own sources, not for any
# line table: Rust's standard library brings its own into a binary built
# without debug info. grep -c, not -q: it reads to the end, so the dumper
# gets no SIGPIPE under pipefail.
case $target in
  *windows*)
    need "$dir/ganymede.exe"
    need "$dir/ganymede.pdb"
    printf '%s\n' "$dir/ganymede.exe" "$dir/ganymede.pdb"
    ;;
  *apple*)
    need "$dir/ganymede"
    need "$dir/ganymede.dSYM"
    # As in apps/apple/scripts/sentry-dsyms.sh: in DWARF 4 dwarfdump prints
    # a file's directory and its name on lines of their own; in DWARF 5 the
    # name can hold the whole path.
    dwarfdump --debug-line "$dir/ganymede.dSYM" 2> /dev/null |
      grep -cE '(include_directories\[ *[0-9]+\] =|name:) "([^"]*/)?crates/ganymede-cli/src["/]' > /dev/null ||
      fail "$dir/ganymede.dSYM has no line tables for ganymede-cli"
    printf '%s\n' "$dir/ganymede" "$dir/ganymede.dSYM"
    ;;
  *)
    need "$dir/ganymede"
    # readelf ends a table's line with the path, in DWARF 4 and 5 alike.
    readelf --debug-dump=rawline -W "$dir/ganymede" 2> /dev/null |
      grep -cE '[[:space:]]([^[:space:]]*/)?crates/ganymede-cli/src(/[^[:space:]]*)?$' > /dev/null ||
      fail "$dir/ganymede has no line tables for ganymede-cli"
    printf '%s\n' "$dir/ganymede"
    ;;
esac
