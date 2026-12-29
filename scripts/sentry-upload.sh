#!/usr/bin/env bash
# Runs a `sentry-cli` upload of debug files or source maps. Sentry having a
# bad moment must not stop a release (#1493), so a failure is tried once
# more after ${SENTRY_RETRY_DELAY:-15} seconds, and a second one leaves a
# warning on the run and exits 0. An attempt still running after
# ${SENTRY_UPLOAD_TIMEOUT:-240} seconds is stopped and counts as a failure,
# so a Sentry that never answers can't use up the job's time.
#   scripts/sentry-upload.sh <what> <sentry-cli arguments...>
# <what> names the upload in the warning.
# This turns every error into a warning, so callers check their inputs
# first: a missing file or missing debug info must still fail the build.
# The CLI's version for uploads is pinned here.
set -euo pipefail
[ $# -ge 2 ] || { echo "usage: sentry-upload.sh <what> <sentry-cli arguments...>" >&2; exit 2; }
what=$1
shift

# macOS has no `timeout` command, so perl: it runs the command in a process
# group of its own and on the time limit, or a signal, ends the whole group.
# Killing only npx would leave its sentry-cli running and holding the step's
# output open. Exits 124 on the limit, else as the command did.
# shellcheck disable=SC2016 # Perl's variables, not the shell's.
limited='
use POSIX qw(WNOHANG);
my $limit = shift;
my $pid;
# Git Bash: the group kill reaches only processes MSYS knows, not what a
# native one (node.exe) started itself. taskkill ends those trees, and goes
# first, while their parents still run.
sub end_windows_trees {
  for my $dir (glob "/proc/[0-9]*") {
    my ($group, $winpid) = map {
      my $n = "";
      if (open my $file, "<", "$dir/$_") { ($n) = (<$file> // "") =~ /(\d+)/; }
      $n // "";
    } "pgid", "winpid";
    system "taskkill //F //T //PID $winpid >/dev/null" if $group eq $pid && $winpid;
  }
}
sub end_group {
  return unless $pid;
  end_windows_trees() if $^O eq "msys" || $^O eq "cygwin";
  kill "-TERM", $pid;
  for (1 .. 20) {
    waitpid $pid, WNOHANG;
    last unless kill "-ZERO", $pid;
    select undef, undef, undef, 0.1;
  }
  kill "-KILL", $pid;
  waitpid $pid, 0;
}
$SIG{ALRM} = sub {
  print STDERR "The upload to Sentry took more than $limit seconds; stopping it.\n";
  end_group();
  exit 124;
};
$SIG{TERM} = sub { end_group(); exit 143 };
$pid = fork() // die "fork: $!\n";
if (!$pid) {
  setpgrp(0, 0);
  exec { $ARGV[0] } @ARGV;
  print STDERR "cannot run $ARGV[0]: $!\n";
  POSIX::_exit(127);
}
# Here too, so that the group exists whichever process runs first.
setpgrp($pid, $pid);
alarm $limit;
waitpid $pid, 0;
exit($? & 127 ? 128 + ($? & 127) : $? >> 8);
'

# In the background and waited for, so that the traps run at once.
pid=
interrupted() {
  if [ -n "$pid" ]; then
    kill -TERM "$pid" 2> /dev/null || true
    wait "$pid" 2> /dev/null || true
  fi
  exit "$1"
}
trap 'interrupted 130' INT
trap 'interrupted 143' TERM
upload() {
  perl -e "$limited" "${SENTRY_UPLOAD_TIMEOUT:-240}" npx --yes @sentry/cli@3.8.2 "$@" &
  pid=$!
  wait "$pid"
}

if upload "$@"; then exit 0; fi
echo "The upload to Sentry failed; trying once more." >&2
sleep "${SENTRY_RETRY_DELAY:-15}"
if upload "$@"; then exit 0; fi
echo "::warning title=Sentry upload failed::$what: the upload to Sentry failed, or Sentry didn't confirm it in time, twice. Crash reports from this build may show no functions or lines."
