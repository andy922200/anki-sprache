#!/usr/bin/env bash
# Writes the version into the package.json files, commits and tags it on master, commits the same
# change on dev, and publishes a Release whose notes are the description of the merged pull request.
# Safe to run again after a partial failure.
# Usage: publish-release.sh <owner/repo> <merged sha> <version>
# Run from the repository root, checked out at <merged sha>; needs GH_TOKEN.
set -euo pipefail

repo=${1:?usage: publish-release.sh <owner/repo> <merged sha> <version>}
sha=${2:?usage: publish-release.sh <owner/repo> <merged sha> <version>}
version=${3:?usage: publish-release.sh <owner/repo> <merged sha> <version>}
tag="v$version"
# The prefix keeps Cloudflare Pages from building a commit that only changes version numbers.
message="[CF-Pages-Skip] chore(release): $tag"
git config user.name 'github-actions[bot]'
git config user.email '41898282+github-actions[bot]@users.noreply.github.com'

write_version() {
  for dir in . app server; do
    (cd "$dir" && npm pkg set version="$version") || return 1
  done
  git add package.json app/package.json server/package.json
}

# dev gets the version change as one commit of its own, without master's merge commits. The number
# is written afresh: cherry-picking would conflict from then on once dev had missed a release.
sync_dev() {
  git fetch --quiet origin dev && git checkout --quiet --detach FETCH_HEAD || return 1
  # Running an older release again must not take dev's number back.
  newest=$(printf '%s\n' "$version" "$(jq -r .version package.json)" | sort -V | tail -n 1)
  [ "$newest" = "$version" ] || return 0
  write_version || return 1
  git diff --cached --quiet && return 0
  git commit --quiet -m "$message" && git push origin HEAD:refs/heads/dev
}

if [ "$(git rev-parse -q --verify "$tag^" || true)" != "$sha" ]; then
  write_version
  git commit --quiet --allow-empty -m "$message"
  git tag -a "$tag" -m "$tag"
  # Rejected as a whole if master has moved on; the run for that newer push releases instead.
  git push --atomic origin HEAD:master "$tag"
fi

# Never forced, and a failure here does not hold back the Release.
sync_dev || echo "::warning::the $tag version was not committed to dev"

if gh release view "$tag" --repo "$repo" >/dev/null 2>&1; then
  echo "release $tag already exists"
  exit 0
fi

notes=$(gh api "repos/$repo/commits/$sha/pulls" \
  --jq "[.[] | select(.base.ref == \"master\" and .merge_commit_sha == \"$sha\")][0].body // \"\"")

if [ -n "${notes//[[:space:]]/}" ]; then
  printf '%s\n' "$notes" |
    gh release create "$tag" --repo "$repo" --verify-tag --title "$tag" --notes-file -
else
  gh release create "$tag" --repo "$repo" --verify-tag --title "$tag" --generate-notes
fi
