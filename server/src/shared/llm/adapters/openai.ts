import OpenAI from 'openai'
import type { LlmAdapter, LlmCompletionInput, LlmCompletionOutput } from '../llmClient.js'
import { LLM_DEFAULT_ATTEMPTS, LLM_REQUEST_TIMEOUT_MS } from '../limits.js'

export function createOpenAIAdapter(apiKey: string, model = 'gpt-4o-mini'): LlmAdapter {
  // Retries are decided per request from `attempts`, so the SDK's own default of 2 must not stack on top.
  const client = new OpenAI({ apiKey, maxRetries: 0 })
  return {
    provider: 'OPENAI',
    model,
    async complete(input: LlmCompletionInput): Promise<LlmCompletionOutput> {
      const res = await client.chat.completions.create(
        {
          model,
          response_format: { type: 'json_object' },
          temperature: 0.5,
          messages: [
            { role: 'system', content: input.system },
            { role: 'user', content: input.user },
          ],
        },
        {
          timeout: input.timeoutMs ?? LLM_REQUEST_TIMEOUT_MS,
          maxRetries: (input.attempts ?? LLM_DEFAULT_ATTEMPTS) - 1,
        },
      )
      const content = res.choices[0]?.message?.content ?? ''
      return {
        content,
        promptTokens: res.usage?.prompt_tokens ?? 0,
        completionTokens: res.usage?.completion_tokens ?? 0,
      }
    },
  }
}
