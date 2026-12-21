import OpenAI from 'openai'
import { type AuthorizeLlmAttempt, completeWithRetry, fetchWithoutRedirects } from '../attempt.js'
import { LlmOutputTruncatedError, LlmRequestError } from '../errors.js'
import type { LlmAdapter, LlmCompletionInput, LlmCompletionOutput } from '../llmClient.js'
import { LLM_REQUEST_TIMEOUT_MS } from '../limits.js'

export function createOpenAIAdapter(
  apiKey: string,
  model = 'gpt-4o-mini',
  authorize?: AuthorizeLlmAttempt,
): LlmAdapter {
  const client = new OpenAI({ apiKey, maxRetries: 0, fetch: fetchWithoutRedirects })
  return {
    provider: 'OPENAI',
    model,
    async complete(input: LlmCompletionInput): Promise<LlmCompletionOutput> {
      const res = await completeWithRetry({
        provider: 'OPENAI',
        input,
        authorize,
        request: (maxTokens) =>
          client.chat.completions.create(
            {
              model,
              ...(model === 'gpt-6-luna' ? { reasoning_effort: 'none' } : {}),
              response_format: { type: 'json_object' },
              max_completion_tokens: maxTokens,
              messages: [
                { role: 'system', content: input.system },
                { role: 'user', content: input.user },
              ],
            },
            { timeout: input.timeoutMs ?? LLM_REQUEST_TIMEOUT_MS, maxRetries: 0 },
          ),
      })
      const usage = {
        promptTokens: res.usage?.prompt_tokens,
        completionTokens: res.usage?.completion_tokens,
      }
      const choice = res.choices[0]
      if (choice?.finish_reason === 'length') throw new LlmOutputTruncatedError(usage)
      const content = choice?.message?.content
      if (!content || choice.finish_reason === 'content_filter')
        throw new LlmRequestError(424, 'LLM_INVALID_RESPONSE', usage)
      return { content, ...usage }
    },
  }
}
