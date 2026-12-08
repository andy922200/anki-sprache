import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

/** The user the image's last stage runs as; each `FROM` starts over as root. */
function runtimeUser(dockerfile: string): string {
  let user = 'root'
  const text = readFileSync(new URL(`../../../${dockerfile}`, import.meta.url), 'utf8')
  for (const line of text.split('\n')) {
    const [instruction, value] = line.trim().split(/\s+/)
    if (instruction === 'FROM') user = 'root'
    if (instruction === 'USER' && value) user = value
  }
  return user
}

describe('production images', () => {
  it.each(['Dockerfile.server', 'Dockerfile.worker'])('%s does not run as root', (dockerfile) => {
    expect(runtimeUser(dockerfile)).toBe('node')
  })
})
