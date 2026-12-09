import { GoogleGenAI } from '@google/genai'
import type { LlmAdapter, LlmCompletionInput, LlmCompletionOutput } from '../llmClient.js'
import { LLM_REQUEST_TIMEOUT_MS } from '../limits.js'
import { retryable } from '../retry.js'

export function createGoogleAdapter(apiKey: string, model = 'gemini-2.5-flash'): LlmAdapter {
  // v1beta, not the SDK's default v1: users pick their own model and preview ones only exist there.
  // No retryOptions: the SDK then sends each request once and `retryable` stays the only retry.
  const ai = new GoogleGenAI({ apiKey, apiVersion: 'v1beta' })

  return {
    provider: 'GOOGLE',
    model,
    async complete(input: LlmCompletionInput): Promise<LlmCompletionOutput> {
      const res = await retryable(
        () =>
          ai.models.generateContent({
            model,
            contents: input.user,
            config: {
              systemInstruction: input.system,
              temperature: 0.5,
              responseMimeType: 'application/json',
              responseJsonSchema: input.jsonSchema,
              httpOptions: { timeout: input.timeoutMs ?? LLM_REQUEST_TIMEOUT_MS },
            },
          }),
        { attempts: input.attempts },
      )
      const content = res.text
      // A blocked prompt or reply is a successful HTTP response that just carries no text.
      if (content === undefined) {
        const reason = res.promptFeedback?.blockReason ?? res.candidates?.[0]?.finishReason
        throw new Error(`Gemini returned no text (${reason ?? 'no candidates'})`)
      }
      const usage = res.usageMetadata
      return {
        content,
        promptTokens: usage?.promptTokenCount ?? 0,
        // Thinking is billed as output but reported apart; the other providers include it.
        completionTokens: (usage?.candidatesTokenCount ?? 0) + (usage?.thoughtsTokenCount ?? 0),
      }
    },
  }
}
