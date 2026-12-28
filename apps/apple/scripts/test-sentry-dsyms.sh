#!/usr/bin/env bash
# Tests the line table check in sentry-dsyms.sh with real dSYMs: one built
# from a file at crates/ganymede-ffi/src passes, in DWARF 4 (what rustc
# writes for Apple) and 5 (clang's default for macOS 15 and later). One from
# a file elsewhere and one with no line tables warn. Uploads nothing.
#
# Usage: apps/apple/scripts/test-sentry-dsyms.sh
# Needs macOS with Xcode's tools. With LLVM's on Linux, put llvm-dwarfdump on
# the PATH as dwarfdump, and give clang the target and linker:
#   CLANG_FLAGS="-target arm64-apple-macos14"
#   CLANG_LINK_FLAGS="$CLANG_FLAGS -fuse-ld=lld -nostdlib -Wl,-platform_version,macos,14.0,14.0"
set -euo pipefail

here=$(cd "$(dirname "$0")" && pwd)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
unset SENTRY_AUTH_TOKEN
failed=0

# check <name> <source path> <DWARF version> <debug flag> <warns|passes>
check() {
  local dir="$work/$1" output got=passes
  mkdir -p "$dir/$(dirname "$2")" "$dir/a.xcarchive/dSYMs"
  echo 'int ganymede_test(int a) { return a + 1; }' > "$dir/$2"
  # Relative paths, as cargo gives rustc. The flags are lists of words.
  # shellcheck disable=SC2086
  (cd "$dir" && clang ${CLANG_FLAGS:-} "-gdwarf-$3" "$4" -x c -c "$2" -o lib.o &&
    clang ${CLANG_LINK_FLAGS:-} -dynamiclib lib.o -o Ganymede &&
    dsymutil Ganymede -o a.xcarchive/dSYMs/Ganymede.app.dSYM 2>/dev/null)
  output=$("$here/sentry-dsyms.sh" "$dir/a.xcarchive" 2>&1)
  if [[ "$output" == *"no line tables for ganymede-ffi"* ]]; then got=warns; fi
  if [ "$got" = "$5" ]; then
    echo "ok: $1 $5"
  else
    echo "FAILED: $1 should be: $5. Output:"
    echo "$output"
    failed=1
  fi
}

check with-tables crates/ganymede-ffi/src/lib.rs 4 -gline-tables-only passes
check with-tables-dwarf5 crates/ganymede-ffi/src/lib.rs 5 -gline-tables-only passes
check other-file crates/ganymede-core/src/lib.rs 4 -gline-tables-only warns
check other-file-dwarf5 crates/ganymede-core/src/lib.rs 5 -gline-tables-only warns
check no-tables crates/ganymede-ffi/src/lib.rs 4 -g0 warns
exit "$failed"
