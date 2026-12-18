import { afterEach, describe, expect, it, vi } from 'vitest'
import type { PrismaClient } from '@/generated/prisma/client.js'
import { encryptSecret } from '@/shared/crypto/aesGcm.js'
import { buildAdapter, getAdapterForUser } from '../llmClient.js'

vi.mock('@/config/env.config.js', () => ({
  env: {
    MASTER_KEY: Buffer.alloc(32, 1).toString('base64'),
    managedLlm: {
      provider: 'GOOGLE',
      model: 'change-me-managed-model',
      apiKey: 'change-me-managed-key',
      dailyRequestLimit: 10,
    },
  },
}))

afterEach(() => vi.unstubAllGlobals())

describe('BYOK LLM factory', () => {
  it.each([
    ['OPENAI', 'gpt-4o-mini'],
    ['ANTHROPIC', 'claude-sonnet-4-6'],
    ['GOOGLE', 'gemini-2.5-flash'],
  ] as const)('keeps the %s fallback model for an unset BYOK preference', (provider, model) => {
    for (const unset of [undefined, null, '', ' \t']) {
      expect(buildAdapter(provider, 'change-me-byok-key', unset)).toMatchObject({ provider, model })
    }
  })

  it('uses the decrypted user key and preferred model even when Managed LLM is configured', async () => {
    const encrypted = encryptSecret('change-me-byok-key')
    const findUnique = vi.fn().mockResolvedValueOnce(encrypted)
    const prisma = { llmApiKey: { findUnique } } as unknown as PrismaClient
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ choices: [{ message: { content: '{}' } }] }))
    vi.stubGlobal('fetch', fetchMock)

    const adapter = await getAdapterForUser(prisma, 'u1', 'OPENAI', 'change-me-byok-model')
    expect(fetchMock).not.toHaveBeenCalled()
    expect(findUnique).toHaveBeenCalledWith({
      where: { userId_provider: { userId: 'u1', provider: 'OPENAI' } },
    })

    await expect(adapter.complete({ system: 'system', user: 'prompt' })).resolves.toMatchObject({
      content: '{}',
    })

    const request = new Request(...fetchMock.mock.calls[0]!)
    expect(request.headers.get('authorization')).toBe('Bearer change-me-byok-key')
    expect(await request.json()).toMatchObject({ model: 'change-me-byok-model' })
  })
})
