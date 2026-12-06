#!/usr/bin/env bash
# Waits for the "Cloudflare Pages" check run of a commit; exits non-zero unless it succeeded.
# Cloudflare builds Pages from Git on its own, and its GitHub app reports each build as a check run.
# Usage: wait-pages-deploy.sh <owner/repo> <sha>   (needs GH_TOKEN; the three times below are for tests)
set -euo pipefail

repo=${1:?usage: wait-pages-deploy.sh <owner/repo> <sha>}
sha=${2:?usage: wait-pages-deploy.sh <owner/repo> <sha>}
interval=${POLL_INTERVAL:-10}
appear_timeout=${APPEAR_TIMEOUT:-300}
done_timeout=${DONE_TIMEOUT:-900}

APP_SLUG=cloudflare-workers-and-pages
CHECK_NAME="Cloudflare Pages"

# The newest matching check run (a re-run adds another), or nothing.
fetch() {
  gh api "repos/$repo/commits/$sha/check-runs?per_page=100" \
    --jq "[.check_runs[] | select(.app.slug == \"$APP_SLUG\" and .name == \"$CHECK_NAME\")] | sort_by(.id) | last // empty"
}

summary() {
  [ -n "${GITHUB_STEP_SUMMARY:-}" ] && printf '%s\n' "$1" >> "$GITHUB_STEP_SUMMARY" || true
}

fail() {
  echo "::error::$1"
  summary "### Cloudflare Pages: $1"
  exit 1
}

start=$SECONDS
run=""
last_error=""
while true; do
  elapsed=$((SECONDS - start))
  if out=$(fetch 2>&1); then
    run=$out
  else
    # A hiccup (or a missing `checks: read`) is retried until the time is up, then reported.
    last_error=$out
    run=""
  fi

  if [ -n "$run" ]; then
    status=$(jq -r '.status' <<<"$run")
    [ "$status" = completed ] && break
    echo "[${elapsed}s] Cloudflare Pages is $status"
    [ "$elapsed" -ge "$done_timeout" ] && fail "still $status after ${done_timeout}s"
  else
    echo "[${elapsed}s] no Cloudflare Pages check run for $sha yet"
    if [ "$elapsed" -ge "$appear_timeout" ]; then
      fail "no check run for ${sha:0:7} appeared within ${appear_timeout}s${last_error:+ (gh: $last_error)}"
    fi
  fi
  sleep "$interval"
done

conclusion=$(jq -r '.conclusion' <<<"$run")
title=$(jq -r '.output.title // ""' <<<"$run")
details=$(jq -r '.details_url // ""' <<<"$run")
preview=$(jq -r '.output.summary // ""' <<<"$run" | grep -oE "https://[A-Za-z0-9.-]+\.pages\.dev" | head -1 || true)

echo "Cloudflare Pages: $conclusion ($title) $details"
summary "### Cloudflare Pages: $conclusion

- Commit: \`${sha:0:7}\`
- Result: $title
- Build: $details
${preview:+- Preview: $preview}"

[ "$conclusion" = success ] || exit 1
