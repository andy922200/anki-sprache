#!/usr/bin/env bash
# Prints the version the commits since the last release tag call for: a feat raises the minor
# number, otherwise a fix or perf raises the patch number. Prints nothing when neither is there.
# A major release is tagged by hand.  Usage: next-version.sh [ref]   (needs full history and tags)
set -euo pipefail

ref=${1:-HEAD}
last=$(git tag --list 'v[0-9]*' --merged "$ref" --sort=-v:refname | sed -n 1p)
[ -n "$last" ] || { echo "no release tag is reachable from $ref" >&2; exit 1; }

subjects=$(git log --no-merges --format=%s "$last..$ref")
IFS=. read -r major minor patch <<<"${last#v}"

if grep -qE '^feat(\([^)]*\))?!?:' <<<"$subjects"; then
  echo "$major.$((minor + 1)).0"
elif grep -qE '^(fix|perf)(\([^)]*\))?!?:' <<<"$subjects"; then
  echo "$major.$minor.$((patch + 1))"
fi
