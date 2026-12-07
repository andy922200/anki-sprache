#!/usr/bin/env bash
# Writes the version into the package.json files, commits and tags it on master, fast-forwards dev
# to it, and publishes a Release whose notes are the description of the merged pull request.
# Safe to run again after a partial failure.
# Usage: publish-release.sh <owner/repo> <merged sha> <version>
# Run from the repository root, checked out at <merged sha>; needs GH_TOKEN.
set -euo pipefail

repo=${1:?usage: publish-release.sh <owner/repo> <merged sha> <version>}
sha=${2:?usage: publish-release.sh <owner/repo> <merged sha> <version>}
version=${3:?usage: publish-release.sh <owner/repo> <merged sha> <version>}
tag="v$version"

if [ "$(git rev-parse -q --verify "$tag^" || true)" != "$sha" ]; then
  for dir in . app server; do
    (cd "$dir" && npm pkg set version="$version")
  done
  git config user.name 'github-actions[bot]'
  git config user.email '41898282+github-actions[bot]@users.noreply.github.com'
  git add package.json app/package.json server/package.json
  # The prefix keeps Cloudflare Pages from building a commit that only changes version numbers.
  git commit --quiet --allow-empty -m "[CF-Pages-Skip] chore(release): $tag"
  git tag -a "$tag" -m "$tag"
  # Rejected as a whole if master has moved on; the run for that newer push releases instead.
  git push --atomic origin HEAD:master "$tag"
fi

# Never forced: if dev has commits of its own it stays put and picks the version up next time.
if ! git push origin "$tag^{commit}:refs/heads/dev"; then
  echo "::warning::dev was not fast-forwarded to $tag"
fi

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
