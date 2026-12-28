#!/usr/bin/env bash
# Prints the commit that a workflow's last successful scheduled run on main
# was at, so a nightly run can build only what changed since (#1402). A run
# that found nothing to build counts: what came before it was built or
# didn't matter. A failed one doesn't, so the next night makes up for it.
#
#   scripts/last-nightly.sh WORKFLOW_FILE
#
# Prints nothing when there is no such run, when a manual run on main since
# then was at another commit, or when GitHub can't be asked: the caller then
# builds. A manual run replaces `main-build` too, so comparing with the
# nightly alone would leave a commit there that was built by hand and then
# reverted. Such a run counts however it ended: it may have uploaded first.
#
# Needs GH_TOKEN (actions: read) and GITHUB_REPOSITORY.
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
manual=$(runs "event=workflow_dispatch&created=%3E$since&per_page=100" \
  '.workflow_runs[].head_sha') || unknown
while read -r other; do
  if [[ -n "$other" && "$other" != "$sha" ]]; then
    echo "A manual run built ${other::12} since the last nightly run; building everything" >&2
    exit 0
  fi
done <<< "$manual"
echo "$sha"
