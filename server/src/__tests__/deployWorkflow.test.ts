import { spawnSync } from 'node:child_process'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const workflow = readFileSync(
  new URL('../../../.github/workflows/deploy.yml', import.meta.url),
  'utf8',
)
const rolloutUrl = new URL('../../../deploy/rollout.sh', import.meta.url)
const sha = 'a'.repeat(40)
const server = `sha256:${'b'.repeat(64)}`
const worker = `sha256:${'c'.repeat(64)}`
const staging = '.rollout.Fixture1'
const prunePattern = /^image prune --force$/m

interface Release {
  newServer: string
  newWorker: string
  oldServer: string
  oldWorker: string
}
const upgradeFromUntagged: Release = {
  newServer: 'new-server-id',
  newWorker: 'new-worker-id',
  oldServer: 'old-server-id',
  oldWorker: 'old-worker-id',
}

// A fake Docker host that keeps local tags and images on disk between rollouts.
interface Host {
  root: string
  tags: Record<string, string>
  images: string[]
}
function createHost(tags: Record<string, string> = {}, images: string[] = []): Host {
  return { root: mkdtempSync(join(tmpdir(), 'phase3-rollout-')), tags, images }
}
function writeHostState(host: Host): void {
  writeFileSync(
    join(host.root, 'tags'),
    Object.entries(host.tags)
      .map(([name, id]) => `${name} ${id}\n`)
      .join(''),
  )
  writeFileSync(join(host.root, 'images'), host.images.map((id) => `${id}\n`).join(''))
}
function readHostState(host: Host): void {
  host.tags = Object.fromEntries(
    readFileSync(join(host.root, 'tags'), 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((line) => line.split(' ') as [string, string]),
  )
  host.images = [
    ...new Set(readFileSync(join(host.root, 'images'), 'utf8').split('\n').filter(Boolean)),
  ]
}

const fakeDocker = String.raw`#!/usr/bin/env bash
set -euo pipefail
printf '%s\n' "$*" >> "$TRACE"
tags="$HOST/tags"
images="$HOST/images"
resolve() {
  case "$1" in
    "$SERVER_IMAGE") echo "$NEW_SERVER_ID" ;;
    "$WORKER_IMAGE") echo "$NEW_WORKER_ID" ;;
    *) awk -v n="$1" '$1 == n { id = $2 } END { if (id == "") exit 1; print id }' "$tags" ||
         { grep -Fx -- "$1" "$images" | head -n 1 | grep . ; } ;;
  esac
}
case "$*" in
  "compose ps --all --quiet server") echo old-server ;;
  "compose ps --all --quiet worker") echo old-worker ;;
  "inspect --format {{.State.Status}} old-"*) echo running ;;
  "inspect --format {{.State.Status}}:{{.State.ExitCode}} old-"*) echo exited:0 ;;
  "inspect --format {{.Image}} old-server") echo "$OLD_SERVER_ID" ;;
  "inspect --format {{.Image}} old-worker") echo "$OLD_WORKER_ID" ;;
  "compose pull server worker")
    [[ $FAULT != pull ]] || exit 1
    printf '%s\n%s\n' "$NEW_SERVER_ID" "$NEW_WORKER_ID" >> "$images" ;;
  "image inspect"*"org.opencontainers.image.revision"*)
    if [[ $FAULT = old-image ]]; then echo old; else echo "$REVISION"; fi ;;
  # Real Docker prints an empty line before it fails on a tag that does not exist.
  "image inspect --format {{.Id}} "*) resolve "$5" || { echo; exit 1; } ;;
  "image tag "*)
    [[ $FAULT != tag ]] || exit 1
    [[ $FAULT != tag-previous || $4 != *:previous ]] || exit 1
    id=$(resolve "$3")
    awk -v n="$4" '$1 != n' "$tags" > "$tags.new"
    mv "$tags.new" "$tags"
    printf '%s %s\n' "$4" "$id" >> "$tags" ;;
  "image prune --force")
    [[ $FAULT != prune ]] || exit 1
    awk -v used="$NEW_SERVER_ID $NEW_WORKER_ID" '
      BEGIN { n = split(used, u, " "); for (i = 1; i <= n; i++) keep[u[i]] = 1 }
      NR == FNR { tagged[$2] = 1; next }
      !($1 in tagged) && !($1 in keep) { next }
      !seen[$1]++ { print }' "$tags" "$images" > "$images.new"
    mv "$images.new" "$images" ;;
  "compose up --detach --no-deps --pull never --force-recreate --wait --wait-timeout 90 server")
    case $FAULT in
      migration) exit 1 ;;
      cancelled) kill -TERM "$PPID"; exit 1 ;;
    esac ;;
  "compose ps --quiet server") echo new-server ;;
  "compose ps --quiet worker") echo new-worker ;;
  "inspect --format {{.State.Running}}"*"new-server")
    if [[ $FAULT = server-not-ready ]]; then echo 'false'; exit; fi
    if [[ $FAULT = mixed ]]; then echo "true old-image-id $SERVER_IMAGE 0"; exit; fi
    echo "true $NEW_SERVER_ID $SERVER_IMAGE 0" ;;
  "inspect --format {{.State.Running}}"*"new-worker") echo "true $NEW_WORKER_ID $WORKER_IMAGE 0" ;;
  "inspect --format {{.State.StartedAt}} new-worker") echo 2026-12-18T00:00:00Z ;;
  "logs --since"*) if [[ $FAULT != worker-not-ready ]]; then echo 'Workers started'; fi ;;
esac
`

function rollout(fault: string, release: Release, host: Host) {
  const { root } = host
  writeHostState(host)
  mkdirSync(join(root, staging), { recursive: true })
  writeFileSync(join(root, staging, 'compose.yml'), '')
  writeFileSync(
    join(root, staging, 'backup.sh'),
    `#!/bin/bash
echo backup >> "$TRACE"
[[ $FAULT != backup ]]
`,
  )
  copyFileSync(rolloutUrl, join(root, staging, 'rollout.sh'))
  writeFileSync(join(root, 'docker'), fakeDocker, { mode: 0o755 })
  // Linux takes the real lock. macOS has no flock, so substitute its lock outcome here.
  const flock = spawnSync('flock', ['--version'])
  if (flock.error || fault === 'locked') {
    writeFileSync(join(root, 'flock'), '#!/bin/bash\n[[ $FAULT != locked ]]\n', { mode: 0o755 })
  }
  writeFileSync(join(root, 'sleep'), '#!/bin/bash\n', { mode: 0o755 })
  const trace = join(root, 'trace')
  writeFileSync(trace, '')
  const result = spawnSync('bash', [`${staging}/rollout.sh`, staging, sha, server, worker], {
    cwd: root,
    env: {
      ...process.env,
      PATH: `${root}:${process.env.PATH}`,
      TRACE: trace,
      HOST: root,
      FAULT: fault,
      REVISION: sha,
      NEW_SERVER_ID: release.newServer,
      NEW_WORKER_ID: release.newWorker,
      OLD_SERVER_ID: release.oldServer,
      OLD_WORKER_ID: release.oldWorker,
    },
    encoding: 'utf8',
    timeout: 5000,
  })
  readHostState(host)
  return {
    status: result.status,
    trace: readFileSync(trace, 'utf8'),
    stderr: result.stderr,
    stagingRemoved: !existsSync(join(root, staging)),
  }
}

// One rollout on a host that has the old images but no local tags yet.
function runRollout(fault: string) {
  const host = createHost({}, [upgradeFromUntagged.oldServer, upgradeFromUntagged.oldWorker])
  try {
    return { ...rollout(fault, upgradeFromUntagged, host), host }
  } finally {
    rmSync(host.root, { recursive: true, force: true })
  }
}

describe('deploy workflow', () => {
  // A file that only a deploy copies to the VM never gets there if changing it starts no deploy.
  it('is triggered by every file it copies to the server', () => {
    const triggers = [...workflow.matchAll(/^ {6}- (\S+)$/gm)].map((m) => m[1])
    const copied = [...workflow.matchAll(/\bscp ((?:deploy\/\S+ )+)/g)].flatMap((match) =>
      match[1]!.trim().split(/\s+/),
    )

    expect(copied.length).toBeGreaterThan(0)
    for (const file of copied) expect(triggers).toContain(file)
  })

  it('stops writers and completes backup and the server boot before starting the worker', () => {
    const result = runRollout('')
    expect(result.status).toBe(0)
    const operations = result.trace.split('\n')
    const required = [
      'compose stop --timeout 15 server',
      'compose stop --timeout 15 worker',
      'backup',
      'compose pull server worker',
      'compose up --detach --no-deps --pull never --force-recreate --wait --wait-timeout 90 server',
      'compose up --detach --no-deps --pull never --force-recreate worker',
      'logs --since 2026-12-18T00:00:00Z new-worker',
      'image tag new-server-id anki-local/server:running',
      'image tag new-worker-id anki-local/worker:running',
      'image prune --force',
    ]
    const index = required.map((op) => operations.indexOf(op))
    expect(index.every((position) => position >= 0)).toBe(true)
    expect(index).toEqual([...index].sort((a, b) => a - b))
    expect(result.trace).not.toMatch(/\b(?:down|restart|redis|postgres|cloudflared)\b/)
  })

  it('protects the running and previous images before it removes dangling ones', () => {
    const result = runRollout('')
    expect(result.status).toBe(0)
    expect(result.host.tags).toEqual({
      'anki-local/server:running': 'new-server-id',
      'anki-local/server:previous': 'old-server-id',
      'anki-local/worker:running': 'new-worker-id',
      'anki-local/worker:previous': 'old-worker-id',
    })
    expect(result.host.images.sort()).toEqual(
      ['new-server-id', 'new-worker-id', 'old-server-id', 'old-worker-id'].sort(),
    )
    const operations = result.trace.split('\n')
    const prune = operations.indexOf('image prune --force')
    for (const tag of [
      'image tag old-server-id anki-local/server:previous',
      'image tag old-worker-id anki-local/worker:previous',
      'image tag new-server-id anki-local/server:running',
      'image tag new-worker-id anki-local/worker:running',
    ]) {
      expect(operations.indexOf(tag)).toBeGreaterThanOrEqual(0)
      expect(operations.indexOf(tag)).toBeLessThan(prune)
    }
  })

  // The fake host removes untagged images that no container uses, as `docker image prune` does.
  it('keeps the running, previous and pinned images across consecutive deployments', () => {
    const pins = {
      'anki-local/server:pinned-20261218': 'pinned-server-id',
      'anki-local/worker:pinned-20261218': 'pinned-worker-id',
    }
    const host = createHost({ ...pins }, [
      'pinned-server-id',
      'pinned-worker-id',
      'legacy-server',
      'legacy-worker',
    ])
    try {
      const release = (name: string, old: string): Release => ({
        newServer: `${name}-server`,
        newWorker: `${name}-worker`,
        oldServer: `${old}-server`,
        oldWorker: `${old}-worker`,
      })
      let previous = 'legacy'
      for (const name of ['a', 'b', 'c']) {
        expect(rollout('', release(name, previous), host).status).toBe(0)
        previous = name
      }
      expect(host.tags).toEqual({
        ...pins,
        'anki-local/server:running': 'c-server',
        'anki-local/server:previous': 'b-server',
        'anki-local/worker:running': 'c-worker',
        'anki-local/worker:previous': 'b-worker',
      })
      expect(host.images.sort()).toEqual(
        [
          'b-server',
          'b-worker',
          'c-server',
          'c-worker',
          'pinned-server-id',
          'pinned-worker-id',
        ].sort(),
      )

      // Redeploying the image that is already running keeps the last previous release.
      expect(rollout('', release('c', 'c'), host).status).toBe(0)
      expect(host.tags['anki-local/server:previous']).toBe('b-server')

      // A failed rollout leaves the tags alone, and the next one still rolls back to the last good image.
      const failed = rollout('migration', release('d', 'c'), host)
      expect(failed.status).not.toBe(0)
      expect(failed.trace).not.toMatch(prunePattern)
      expect(host.tags['anki-local/server:running']).toBe('c-server')
      expect(host.images).toContain('c-server')
      expect(rollout('', release('e', 'd'), host).status).toBe(0)
      expect(host.tags['anki-local/server:previous']).toBe('c-server')
      expect(host.tags['anki-local/worker:previous']).toBe('c-worker')
      expect(host.images).not.toContain('d-server')
      expect(host.tags).toMatchObject(pins)
      expect(host.images).toEqual(expect.arrayContaining(['pinned-server-id', 'pinned-worker-id']))
    } finally {
      rmSync(host.root, { recursive: true, force: true })
    }
  }, 30_000)

  it('still rolls out when image cleanup fails, and says so', () => {
    const result = runRollout('prune')
    expect(result.status).toBe(0)
    expect(result.stderr).toContain('WARNING: dangling image cleanup failed')
    expect(result.host.tags['anki-local/server:running']).toBe('new-server-id')
    expect(result.trace).not.toContain('compose stop --timeout 15 worker server')
  })

  it('skips cleanup and warns when a rollback image cannot be protected', () => {
    const result = runRollout('tag-previous')
    expect(result.status).toBe(0)
    expect(result.stderr).toContain('WARNING: rollback images are not protected')
    expect(result.trace).not.toMatch(prunePattern)
    expect(result.trace).not.toContain('compose stop --timeout 15 worker server')
  })

  it('changes nothing when the current images cannot be protected before the rollout', () => {
    const result = runRollout('tag')
    expect(result.status).not.toBe(0)
    expect(result.trace).not.toContain('compose stop')
    expect(result.trace).not.toContain('compose pull')
  })

  it('limits image cleanup to dangling images under the host lock', () => {
    const script = readFileSync(rolloutUrl, 'utf8')
    expect(script).toMatch(/docker image prune --force/)
    expect(script).not.toMatch(
      /prune\s+(?:-\S*a|--all)|system\s+prune|volume\s+prune|\brmi\b|image\s+(?:rm|untag)|\bvolume\s+rm/,
    )
    expect(script.indexOf('flock -n 9')).toBeLessThan(script.indexOf('docker image prune'))
  })

  it.each(['backup', 'pull', 'old-image', 'migration', 'server-not-ready', 'mixed', 'cancelled'])(
    'does not start the worker when the rollout fails at %s',
    (fault) => {
      const result = runRollout(fault)
      expect(result.status).not.toBe(0)
      expect(result.trace).not.toContain(
        'compose up --detach --no-deps --pull never --force-recreate worker',
      )
      expect(result.trace).toContain('compose stop --timeout 15 worker server')
      expect(result.trace).not.toMatch(prunePattern)
      expect(result.host.tags['anki-local/server:running']).toBe('old-server-id')
      expect(result.host.tags['anki-local/worker:running']).toBe('old-worker-id')
      expect(result.host.tags['anki-local/server:previous']).toBeUndefined()
    },
  )

  it('stops both services when the new worker does not become ready', () => {
    const result = runRollout('worker-not-ready')
    expect(result.status).not.toBe(0)
    expect(result.trace).toContain(
      'compose up --detach --no-deps --pull never --force-recreate worker',
    )
    expect(result.trace.trimEnd().endsWith('compose stop --timeout 15 worker server')).toBe(true)
    expect(result.trace).not.toMatch(prunePattern)
  })

  it('makes no Docker calls when another deployment owns the host lock', () => {
    const result = runRollout('locked')
    expect([result.status, result.trace, result.stagingRemoved]).toEqual([1, '', true])
  })

  it('keeps SSH routed independently of the API hostname', () => {
    expect(workflow).toContain('ProxyCommand cloudflared access ssh --hostname %h')
    expect(workflow).not.toContain('https://anki-api.smlpoints.com/health')
  })
})
