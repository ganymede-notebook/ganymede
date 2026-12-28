#!/usr/bin/env bash
# Prints the commit that a workflow's last successful scheduled run on main
# was at, so a nightly run can build only what changed since (#1402). A run
# that found nothing to build counts: what came before it was built or
# didn't matter.
#
#   scripts/last-nightly.sh WORKFLOW_FILE
#
# Prints nothing when there is no such run, when a later nightly or manual run
# on main was at another commit, or when GitHub can't be asked: the caller
# then builds. Such a run may have replaced `main-build`, also when it failed
# after its upload, so comparing with the last successful night alone would
# leave a commit there that was built since and then reverted. Pushes don't
# count: they never touch `main-build`.
#
# Needs GH_TOKEN (actions: read), GITHUB_REPOSITORY and GITHUB_RUN_ID (the
# current run, which doesn't count either).
set -euo pipefail
workflow=${1:?usage: scripts/last-nightly.sh WORKFLOW_FILE}

# runs QUERY FILTER. On an error `gh api` prints GitHub's answer to stdout, so
# the callers use what it prints only when it succeeds.
runs() {
  gh api "repos/$GITHUB_REPOSITORY/actions/workflows/$workflow/runs?branch=main&$1" --jq "$2"
}
unknown() {
  echo "::warning::could not read $workflow's last runs; building everything" >&2
  exit 0
}

last=$(runs 'event=schedule&status=success&per_page=1' \
  '.workflow_runs[0] // empty | "\(.head_sha) \(.created_at)"') || unknown
[[ -n "$last" ]] || exit 0
read -r sha since <<< "$last"
for event in schedule workflow_dispatch; do
  later=$(runs "event=$event&created=%3E$since&per_page=100" \
    ".workflow_runs[] | select(.id != $GITHUB_RUN_ID) | .head_sha") || unknown
  while read -r other; do
    if [[ -n "$other" && "$other" != "$sha" ]]; then
      echo "A later run ($event) was at ${other::12}; building everything" >&2
      exit 0
    fi
  done <<< "$later"
done
echo "$sha"
