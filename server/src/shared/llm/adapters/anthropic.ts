import Anthropic from '@anthropic-ai/sdk'
import { type AuthorizeLlmAttempt, completeWithRetry, fetchWithoutRedirects } from '../attempt.js'
import { LlmOutputTruncatedError, LlmRequestError } from '../errors.js'
import type { LlmAdapter, LlmCompletionInput, LlmCompletionOutput } from '../llmClient.js'
import { LLM_REQUEST_TIMEOUT_MS } from '../limits.js'

export function createAnthropicAdapter(
  apiKey: string,
  model = 'claude-sonnet-4-6',
  authorize?: AuthorizeLlmAttempt,
): LlmAdapter {
  const client = new Anthropic({ apiKey, maxRetries: 0, fetch: fetchWithoutRedirects })
  return {
    provider: 'ANTHROPIC',
    model,
    async complete(input: LlmCompletionInput): Promise<LlmCompletionOutput> {
      const res = await completeWithRetry({
        provider: 'ANTHROPIC',
        input,
        authorize,
        request: (maxTokens) =>
          client.messages.create(
            {
              model,
              max_tokens: maxTokens,
              system: `${input.system}\n\nAlways respond with a single JSON object and no prose.`,
              messages: [{ role: 'user', content: input.user }],
            },
            { timeout: input.timeoutMs ?? LLM_REQUEST_TIMEOUT_MS, maxRetries: 0 },
          ),
      })
      const usage = {
        promptTokens: res.usage?.input_tokens,
        completionTokens: res.usage?.output_tokens,
      }
      if (res.stop_reason === 'max_tokens') throw new LlmOutputTruncatedError(usage)
      const content = res.content
        .filter((b): b is Anthropic.TextBlock => b.type === 'text')
        .map((b) => b.text)
        .join('')
      if (!content || res.stop_reason === 'refusal')
        throw new LlmRequestError(424, 'LLM_INVALID_RESPONSE', usage)
      return { content, ...usage }
    },
  }
}
