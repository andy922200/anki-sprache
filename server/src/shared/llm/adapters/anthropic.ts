import Anthropic from '@anthropic-ai/sdk'
import { LlmOutputTruncatedError } from '../errors.js'
import type { LlmAdapter, LlmCompletionInput, LlmCompletionOutput } from '../llmClient.js'
import { LLM_DEFAULT_ATTEMPTS, LLM_REQUEST_TIMEOUT_MS } from '../limits.js'

// Enough for the short replies (examples for one card); a long one passes `maxTokens`.
const DEFAULT_MAX_TOKENS = 2048

export function createAnthropicAdapter(apiKey: string, model = 'claude-sonnet-4-6'): LlmAdapter {
  // Retries are decided per request from `attempts`, so the SDK's own default of 2 must not stack on top.
  const client = new Anthropic({ apiKey, maxRetries: 0 })
  return {
    provider: 'ANTHROPIC',
    model,
    async complete(input: LlmCompletionInput): Promise<LlmCompletionOutput> {
      const res = await client.messages.create(
        {
          model,
          max_tokens: input.maxTokens ?? DEFAULT_MAX_TOKENS,
          temperature: 0.5,
          system: input.system + '\n\nAlways respond with a single JSON object and no prose.',
          messages: [{ role: 'user', content: input.user }],
        },
        {
          timeout: input.timeoutMs ?? LLM_REQUEST_TIMEOUT_MS,
          maxRetries: (input.attempts ?? LLM_DEFAULT_ATTEMPTS) - 1,
        },
      )
      // Half a JSON object would only fail later as an invalid shape, hiding why.
      if (res.stop_reason === 'max_tokens') throw new LlmOutputTruncatedError()
      const content = res.content
        .filter((b): b is Anthropic.TextBlock => b.type === 'text')
        .map((b) => b.text)
        .join('')
      return {
        content,
        promptTokens: res.usage.input_tokens,
        completionTokens: res.usage.output_tokens,
      }
    },
  }
}
