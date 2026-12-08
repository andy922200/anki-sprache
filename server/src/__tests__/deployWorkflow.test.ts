import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const workflow = readFileSync(
  new URL('../../../.github/workflows/deploy.yml', import.meta.url),
  'utf8',
)

describe('deploy workflow', () => {
  // A file that only a deploy copies to the VM never gets there if changing it starts no deploy.
  it('is triggered by every file it copies to the server', () => {
    const triggers = [...workflow.matchAll(/^ {6}- (\S+)$/gm)].map((m) => m[1])
    const copied = [...workflow.matchAll(/\bscp (deploy\/\S+)/g)].map((m) => m[1])

    expect(copied.length).toBeGreaterThan(0)
    for (const file of copied) expect(triggers).toContain(file)
  })
})
