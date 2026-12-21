#!/usr/bin/env bash
# Waits for the other push workflows of a commit; exits non-zero unless all of them succeeded,
# and unless the newest deploy and app-check runs on master did too.
# pages.yml runs on every push to master, so once its run is listed the others are too.
# Usage: wait-workflows.sh <owner/repo> <sha>   (needs GH_TOKEN; the three times below are for tests)
set -euo pipefail

repo=${1:?usage: wait-workflows.sh <owner/repo> <sha>}
sha=${2:?usage: wait-workflows.sh <owner/repo> <sha>}
settle=${SETTLE_SECONDS:-30}
interval=${POLL_INTERVAL:-15}
limit=${DONE_TIMEOUT:-1800}

# One line per run: name, status, conclusion.
fetch() {
  gh api "repos/$repo/actions/runs?head_sha=$sha&event=push&per_page=100" \
    --jq '.workflow_runs[] | select(.name != "release") | [.name, .status, .conclusion // "-"] | @tsv'
}

sleep "$settle"
start=$SECONDS
while true; do
  runs=$(fetch) || runs=""
  pending=$(awk -F'\t' 'NF && $2 != "completed"' <<<"$runs")
  if grep -q $'^pages\t' <<<"$runs" && [ -z "$pending" ]; then
    break
  fi
  if [ $((SECONDS - start)) -ge "$limit" ]; then
    echo "::error::workflows of ${sha:0:7} did not finish within ${limit}s; not releasing"
    exit 1
  fi
  echo "[$((SECONDS - start))s] waiting: ${pending:-for the pages run to appear}"
  sleep "$interval"
done

echo "$runs"
if [ -n "$(awk -F'\t' 'NF && $3 !~ /^(success|skipped|neutral)$/' <<<"$runs")" ]; then
  echo "::error::a workflow of ${sha:0:7} did not succeed; not releasing"
  exit 1
fi

# These two only run when their paths change. One that failed on an earlier push leaves those
# commits unshipped or unchecked, even if this push did not start it at all. A run of this push
# that succeeded is already the newest, and the run listing can still lag behind it and show the
# earlier push, so only the workflows this push did not run are looked up.
for name in deploy app-check; do
  if awk -F'\t' -v n="$name" '$1 == n && $3 == "success" { found = 1 } END { exit !found }' <<<"$runs"; then
    continue
  fi
  workflow="$name.yml"
  last=$(gh api "repos/$repo/actions/workflows/$workflow/runs?branch=master&status=completed&per_page=1" \
    --jq '.workflow_runs[0].conclusion // "none"')
  if [ "$last" != success ] && [ "$last" != none ]; then
    echo "::error::the newest $workflow run on master ended as $last; not releasing"
    exit 1
  fi
done
