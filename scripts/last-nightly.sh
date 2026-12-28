#!/usr/bin/env bash
# Prints the commit that a workflow's last successful scheduled run on main
# was at, so a nightly run can build only what changed since (#1402). A run
# that found nothing to build counts: what came before it was built or
# didn't matter. A failed one doesn't, so the next night makes up for it.
#
#   scripts/last-nightly.sh WORKFLOW_FILE
#
# Prints nothing when there is no such run, or when GitHub can't be asked:
# the caller then builds. Needs GH_TOKEN (actions: read) and
# GITHUB_REPOSITORY.
set -euo pipefail
workflow=${1:?usage: scripts/last-nightly.sh WORKFLOW_FILE}
query='branch=main&event=schedule&status=success&per_page=1'
# On an error `gh api` prints GitHub's answer to stdout, so print only what a
# successful call returned.
if sha=$(gh api "repos/$GITHUB_REPOSITORY/actions/workflows/$workflow/runs?$query" \
  --jq '.workflow_runs[0].head_sha // empty'); then
  echo "$sha"
else
  echo "::warning::could not read $workflow's last nightly run; building everything" >&2
fi
