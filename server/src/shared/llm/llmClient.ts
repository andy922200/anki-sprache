import type { LlmProvider, PrismaClient } from '@/generated/prisma/client.js'
import type { AuthorizeLlmAttempt } from './attempt.js'
import type { LlmUsage } from './errors.js'
import { decryptSecret } from '@/shared/crypto/aesGcm.js'
import { createOpenAIAdapter } from './adapters/openai.js'
import { createAnthropicAdapter } from './adapters/anthropic.js'
import { createGoogleAdapter } from './adapters/google.js'

export interface LlmCompletionInput {
  system: string
  user: string
  /** Total tries on retryable upstream errors; interactive callers pass 1 to fail fast. */
  attempts?: number
  /** How long one try may take; interactive callers pass less than the page is willing to wait. */
  timeoutMs?: number
  /** Cap on the reply, with a finite default for short requests. */
  maxTokens?: number
  /** Shape the JSON reply must take. Only Google enforces it; the others rely on the prompt and the caller's own parsing. */
  jsonSchema?: object
}

export interface LlmCompletionOutput extends LlmUsage {
  content: string
}

export interface LlmAdapter {
  provider: LlmProvider
  model: string
  complete: (input: LlmCompletionInput) => Promise<LlmCompletionOutput>
}

export function buildAdapter(
  provider: LlmProvider,
  apiKey: string,
  model?: string | null,
  authorize?: AuthorizeLlmAttempt,
): LlmAdapter {
  // Treat empty string as unset so the adapter's default model kicks in.
  const m = model && model.trim().length > 0 ? model : undefined
  switch (provider) {
    case 'OPENAI':
      return createOpenAIAdapter(apiKey, m, authorize)
    case 'ANTHROPIC':
      return createAnthropicAdapter(apiKey, m, authorize)
    case 'GOOGLE':
      return createGoogleAdapter(apiKey, m, authorize)
  }
}

export async function getAdapterForUser(
  prisma: PrismaClient,
  userId: string,
  provider: LlmProvider,
  model?: string | null,
): Promise<LlmAdapter> {
  const record = await prisma.llmApiKey.findUnique({
    where: { userId_provider: { userId, provider } },
  })
  if (!record) throw new Error(`No API key for provider ${provider}`)
  const apiKey = decryptSecret({
    encryptedKey: record.encryptedKey,
    iv: record.iv,
    authTag: record.authTag,
  })
  return buildAdapter(provider, apiKey, model)
}
