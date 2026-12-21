#!/usr/bin/env bash
set -euo pipefail

staging=${1:?missing staging directory}
sha=${2:?missing Git SHA}
server_digest=${3:?missing server digest}
worker_digest=${4:?missing worker digest}
[[ $staging =~ ^\.rollout\.[a-zA-Z0-9]{8}$ && $sha =~ ^[a-f0-9]{40}$ && $server_digest =~ ^sha256:[a-f0-9]{64}$ &&
   $worker_digest =~ ^sha256:[a-f0-9]{64}$ && $server_digest != "$worker_digest" ]]
export SERVER_IMAGE="ghcr.io/andy922200/anki-server@$server_digest"
export WORKER_IMAGE="ghcr.io/andy922200/anki-worker@$worker_digest"

changing_services=false
cleanup() {
  local status=$?
  trap - EXIT
  if [[ $status != 0 ]] && $changing_services; then
    echo 'Rollout failed. Stopping application containers for investigation.' >&2
    docker compose stop --timeout 15 worker server ||
      echo 'Could not confirm that both containers stopped' >&2
  fi
  rm -f -- "$staging/compose.yml" "$staging/backup.sh" "$staging/rollout.sh"
  rmdir -- "$staging"
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM HUP

# A disconnected Actions runner may leave the remote command running. Losing the race still
# removes this run's staging directory, and touches no containers because nothing changed yet.
exec 9>.rollout.lock
flock -n 9 || { echo 'Another rollout is still running on this host' >&2; exit 1; }

install -m 644 "$staging/compose.yml" compose.yml.new
mv -f compose.yml.new compose.yml
install -m 755 "$staging/backup.sh" backup.sh.new
mv -f backup.sh.new backup.sh

stop_service() {
  local service=$1 container state
  container=$(docker compose ps --all --quiet "$service")
  if [[ -n $container ]]; then
    state=$(docker inspect --format '{{.State.Status}}' "$container")
    case "$state" in
      exited|created) return ;;
    esac
    docker compose stop --timeout 15 "$service"
    state=$(docker inspect --format '{{.State.Status}}:{{.State.ExitCode}}' "$container")
    if [[ $state != exited:0 && ( $service != server || $state != exited:143 ) ]]; then
      echo "$service did not stop cleanly: $state" >&2
      return 1
    fi
  fi
}

verify_image() {
  local revision
  revision=$(docker image inspect --format '{{index .Config.Labels "org.opencontainers.image.revision"}}' "$1")
  [[ $revision = "$sha" ]]
}

running_container() {
  local service=$1 image=$2 container expected current
  container=$(docker compose ps --quiet "$service") || return 1
  [[ -n $container ]] || return 1
  expected=$(docker image inspect --format '{{.Id}}' "$image") || return 1
  current=$(docker inspect --format '{{.State.Running}} {{.Image}} {{.Config.Image}} {{.RestartCount}}' "$container") || return 1
  [[ $current = "true $expected $image 0" ]] || return 1
  printf '%s\n' "$container"
}

# Local tags keep rollback images out of the dangling-image cleanup. Rollouts only move
# :running and :previous. Manually created :pinned-* tags are never touched here.
local_tag() { printf 'anki-local/%s:%s\n' "$1" "$2"; }

# Docker prints an empty line before it fails on a missing tag, so print only a real ID.
image_id() {
  local id
  id=$(docker image inspect --format '{{.Id}}' "$1" 2>/dev/null) && [[ -n $id ]] || return 1
  printf '%s\n' "$id"
}

# The last image that ran successfully: its :running tag, else the image of the current container.
last_good_image() {
  local container
  image_id "$(local_tag "$1" running)" && return 0
  container=$(docker compose ps --all --quiet "$1") || return 0
  [[ -n $container ]] && docker inspect --format '{{.Image}}' "$container" 2>/dev/null || true
}

# Called after the images were checked. The :running and :previous tags are the only protection
# the cleanup below relies on, so each tag is read back before it counts.
protect_rollback_image() {
  local service=$1 image=$2 previous=$3 new
  new=$(image_id "$image") || return 1
  if [[ -n $previous && $previous != "$new" ]]; then
    docker image tag "$previous" "$(local_tag "$service" previous)" || return 1
    [[ $(image_id "$(local_tag "$service" previous)") = "$previous" ]] || return 1
  fi
  docker image tag "$new" "$(local_tag "$service" running)" || return 1
  [[ $(image_id "$(local_tag "$service" running)") = "$new" ]]
}

finish_rollout() {
  if protect_rollback_image server "$SERVER_IMAGE" "$previous_server" &&
    protect_rollback_image worker "$WORKER_IMAGE" "$previous_worker"; then
    # Dangling images only. Tagged and in-use images, volumes and containers stay as they are.
    docker image prune --force >/dev/null ||
      echo 'WARNING: dangling image cleanup failed; the rollout itself succeeded' >&2
  else
    echo 'WARNING: rollback images are not protected; skipped image cleanup' >&2
  fi
  echo "Server and worker ready for $sha"
  exit 0
}

# Before anything changes: if the host has never tagged its images, protect the ones that run now.
previous_server=$(last_good_image server)
previous_worker=$(last_good_image worker)
for service in server worker; do
  previous=previous_$service
  if [[ -n ${!previous} ]] && ! image_id "$(local_tag "$service" running)" >/dev/null; then
    docker image tag "${!previous}" "$(local_tag "$service" running)"
  fi
done

changing_services=true
stop_service server
stop_service worker
./backup.sh
docker compose pull server worker
verify_image "$SERVER_IMAGE"
verify_image "$WORKER_IMAGE"

# /health becomes available only after migrate deploy and seed succeed.
docker compose up --detach --no-deps --pull never --force-recreate --wait --wait-timeout 90 server
running_container server "$SERVER_IMAGE" >/dev/null

docker compose up --detach --no-deps --pull never --force-recreate worker
worker=$(running_container worker "$WORKER_IMAGE")
started=$(docker inspect --format '{{.State.StartedAt}}' "$worker")
for ((attempt = 0; attempt < 12; attempt++)); do
  if docker logs --since "$started" "$worker" 2>&1 | grep -F 'Workers started' >/dev/null; then
    running_container server "$SERVER_IMAGE" >/dev/null
    [[ $(running_container worker "$WORKER_IMAGE") = "$worker" ]]
    finish_rollout
  fi
  running_container worker "$WORKER_IMAGE" >/dev/null
  sleep 5
done
echo 'Worker readiness timed out' >&2
exit 1
