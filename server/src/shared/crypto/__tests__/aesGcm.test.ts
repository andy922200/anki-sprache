import { createHash } from 'node:crypto'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { decryptSecret, encryptSecret } from '../aesGcm.js'

const MASTER_KEY = Buffer.alloc(32, 7).toString('base64')
const env = vi.hoisted(() => ({ MASTER_KEY: '' }))
vi.mock('@/config/env.config.js', () => ({ env }))

const SECRET = 'sk-test-0123456789'

/** The same bytes with one bit of the first one flipped. */
function tampered(bytes: Uint8Array): Uint8Array {
  const copy = Uint8Array.from(bytes)
  copy[0] = copy[0]! ^ 1
  return copy
}

beforeEach(() => {
  env.MASTER_KEY = MASTER_KEY
})

describe('encryptSecret / decryptSecret', () => {
  it.each([SECRET, '密鑰 🔑', 'x'.repeat(500)])('returns what was encrypted: %s', (plaintext) => {
    expect(decryptSecret(encryptSecret(plaintext))).toBe(plaintext)
  })

  it('reads the Buffers a database row comes back as', () => {
    const blob = encryptSecret(SECRET)

    const row = {
      encryptedKey: Buffer.from(blob.encryptedKey),
      iv: Buffer.from(blob.iv),
      authTag: Buffer.from(blob.authTag),
    }

    expect(decryptSecret(row)).toBe(SECRET)
  })

  // Keys already stored must stay readable: a change of algorithm or layout breaks this.
  it('reads a value stored with the current format', () => {
    const stored = {
      encryptedKey: Buffer.from('058aa4c4e4d09e6bb5f9be4416580254', 'hex'),
      iv: Buffer.alloc(12, 1),
      authTag: Buffer.from('0cc58e6a4efe3615f9fc4fa49e0518d2', 'hex'),
    }

    expect(decryptSecret(stored)).toBe('sk-stored-before')
  })

  it('does not keep the plaintext and never reuses an IV', () => {
    const first = encryptSecret(SECRET)
    const second = encryptSecret(SECRET)

    expect(Buffer.from(first.encryptedKey).includes(SECRET)).toBe(false)
    expect(first.iv).toHaveLength(12)
    expect(first.authTag).toHaveLength(16)
    expect(second.iv).not.toEqual(first.iv)
    expect(second.encryptedKey).not.toEqual(first.encryptedKey)
  })

  it('fingerprints the plaintext, the same every time', () => {
    const expected = createHash('sha256').update(SECRET).digest('hex').slice(0, 12)

    expect(encryptSecret(SECRET).keyFingerprint).toBe(expected)
    expect(encryptSecret(SECRET).keyFingerprint).toBe(expected)
  })

  it.each(['encryptedKey', 'iv', 'authTag'] as const)('rejects a changed %s', (field) => {
    const blob = encryptSecret(SECRET)

    expect(() => decryptSecret({ ...blob, [field]: tampered(blob[field]) })).toThrow()
  })

  // A short tag is far easier to forge than the 16 bytes that were written.
  it('rejects a shortened auth tag', () => {
    const blob = encryptSecret(SECRET)

    expect(() => decryptSecret({ ...blob, authTag: blob.authTag.slice(0, 4) })).toThrow()
  })

  it('rejects a value encrypted with another master key', () => {
    const blob = encryptSecret(SECRET)
    env.MASTER_KEY = Buffer.alloc(32, 9).toString('base64')

    expect(() => decryptSecret(blob)).toThrow()
  })
})
