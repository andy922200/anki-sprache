import type { LlmProvider } from '@/generated/prisma/client.js'
import { LlmRequestError, toLlmRequestError } from './errors.js'
import type { LlmCompletionInput } from './llmClient.js'
import { LLM_DEFAULT_ATTEMPTS, LLM_DEFAULT_MAX_TOKENS } from './limits.js'
import { retryable } from './retry.js'

export type AuthorizeLlmAttempt = () => Promise<void>

// Prevent a redirect from issuing an uncounted second request or forwarding a credential.
export const fetchWithoutRedirects: typeof fetch = (input, init) =>
  fetch(input, { ...init, redirect: 'error' })

export async function completeWithRetry<T>(options: {
  provider: LlmProvider
  input: LlmCompletionInput
  authorize?: AuthorizeLlmAttempt
  request: (maxTokens: number) => Promise<T>
}): Promise<T> {
  const { provider, input, authorize, request } = options
  const maxTokens = input.maxTokens ?? LLM_DEFAULT_MAX_TOKENS
  const attempts = input.attempts ?? LLM_DEFAULT_ATTEMPTS
  if (
    !Number.isSafeInteger(maxTokens) ||
    maxTokens < 1 ||
    (authorize && maxTokens > 8012) ||
    !Number.isSafeInteger(attempts) ||
    attempts < 1 ||
    (authorize &&
      (attempts > LLM_DEFAULT_ATTEMPTS || input.system.length + input.user.length > 24000))
  ) {
    throw new LlmRequestError(424, 'LLM_INVALID_RESPONSE')
  }

  return retryable(
    async () => {
      await authorize?.()
      try {
        return await request(maxTokens)
      } catch (err) {
        throw toLlmRequestError(err, provider)
      }
    },
    { attempts, shouldRetry: (err) => err instanceof LlmRequestError && err.retryable },
  )
}
