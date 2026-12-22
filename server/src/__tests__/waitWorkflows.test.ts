import { spawnSync } from 'node:child_process'
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const script = new URL('../../../.github/scripts/wait-workflows.sh', import.meta.url).pathname
const sha = 'a'.repeat(40)

interface Run {
  name: string
  status: string
  conclusion: string | null
  head_sha: string
}
const run = (name: string, conclusion: string | null, head = sha): Run => ({
  name,
  status: conclusion === null ? 'in_progress' : 'completed',
  conclusion,
  head_sha: head,
})

// A fake `gh` that answers the two kinds of API calls from fixtures, filtering them with the real
// jq expression the script passes. `thisPush` is the runs of the merged commit; `newest` is what the
// per-workflow listing returns, newest first.
function waitFor(thisPush: Run[], newest: Record<string, Run[]>) {
  const dir = mkdtempSync(join(tmpdir(), 'wait-workflows-'))
  try {
    const fixture = (runs: Run[]) => JSON.stringify({ workflow_runs: runs })
    writeFileSync(join(dir, 'push.json'), fixture(thisPush))
    for (const [workflow, runs] of Object.entries(newest)) {
      writeFileSync(join(dir, `${workflow}.json`), fixture(runs))
    }
    writeFileSync(
      join(dir, 'gh'),
      `#!/usr/bin/env bash
case "$2" in
  *head_sha=*) file=push.json ;;
  *workflows/deploy.yml/*) file=deploy.yml.json ;;
  *workflows/app-check.yml/*) file=app-check.yml.json ;;
  *) exit 1 ;;
esac
# The status=completed listing returns completed runs only, as GitHub does.
if [[ $2 == *status=completed* ]]; then
  jq '.workflow_runs |= map(select(.status == "completed"))' "$HOST/$file" | jq -r "$4"
else
  jq -r "$4" "$HOST/$file"
fi
`,
    )
    chmodSync(join(dir, 'gh'), 0o755)
    const result = spawnSync('bash', [script, 'o/r', sha], {
      env: {
        ...process.env,
        PATH: `${dir}:${process.env.PATH}`,
        HOST: dir,
        SETTLE_SECONDS: '0',
        POLL_INTERVAL: '0',
        DONE_TIMEOUT: '5',
      },
      encoding: 'utf8',
      timeout: 10000,
    })
    return { status: result.status, output: `${result.stdout}${result.stderr}` }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

const earlier = 'e'.repeat(40)
const noEarlierFailure = {
  'deploy.yml': [run('deploy', 'success', earlier)],
  'app-check.yml': [run('app-check', 'success', earlier)],
}

describe('wait-workflows.sh', () => {
  it('releases when every workflow of the push succeeded', () => {
    const result = waitFor(
      [run('pages', 'success'), run('deploy', 'success'), run('app-check', 'success')],
      noEarlierFailure,
    )
    expect(result.status).toBe(0)
  })

  // The run listing can lag behind the run that just finished and still show the earlier push as
  // the newest. The push's own runs are the authority for the workflows it started.
  it('does not let a stale listing of an earlier failed deploy block a deploy that succeeded', () => {
    const result = waitFor([run('pages', 'success'), run('deploy', 'success')], {
      ...noEarlierFailure,
      'deploy.yml': [run('deploy', 'failure', earlier)],
    })
    expect(result.status).toBe(0)
  })

  it('stops when a workflow of the push did not succeed', () => {
    const result = waitFor([run('pages', 'success'), run('deploy', 'failure')], noEarlierFailure)
    expect(result.status).toBe(1)
    expect(result.output).toContain('did not succeed; not releasing')
  })

  it('stops when the push did not run deploy and the newest earlier deploy run failed', () => {
    const result = waitFor([run('pages', 'success')], {
      ...noEarlierFailure,
      'deploy.yml': [run('deploy', 'failure', earlier)],
    })
    expect(result.status).toBe(1)
    expect(result.output).toContain('the newest deploy.yml run on master ended as failure')
  })

  it('stops when the push did not run app-check and the newest earlier one failed', () => {
    const result = waitFor([run('pages', 'success')], {
      ...noEarlierFailure,
      'app-check.yml': [run('app-check', 'failure', earlier)],
    })
    expect(result.status).toBe(1)
    expect(result.output).toContain('the newest app-check.yml run on master ended as failure')
  })

  it('releases when the push skipped deploy and the newest earlier deploy run succeeded', () => {
    const result = waitFor([run('pages', 'success')], noEarlierFailure)
    expect(result.status).toBe(0)
  })
})
