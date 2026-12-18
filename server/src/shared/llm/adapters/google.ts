import { GoogleGenAI } from '@google/genai'
import { type AuthorizeLlmAttempt, completeWithRetry, fetchWithoutRedirects } from '../attempt.js'
import { LlmOutputTruncatedError, LlmRequestError } from '../errors.js'
import type { LlmAdapter, LlmCompletionInput, LlmCompletionOutput } from '../llmClient.js'
import { LLM_REQUEST_TIMEOUT_MS } from '../limits.js'

export function createGoogleAdapter(
  apiKey: string,
  model = 'gemini-2.5-flash',
  authorize?: AuthorizeLlmAttempt,
): LlmAdapter {
  const ai = new GoogleGenAI({ apiKey, apiVersion: 'v1beta' })

  return {
    provider: 'GOOGLE',
    model,
    async complete(input: LlmCompletionInput): Promise<LlmCompletionOutput> {
      const res = await completeWithRetry({
        provider: 'GOOGLE',
        input,
        authorize,
        request: (maxTokens) =>
          ai.models.generateContent({
            model,
            contents: input.user,
            config: {
              systemInstruction: input.system,
              temperature: 0.5,
              maxOutputTokens: maxTokens,
              responseMimeType: 'application/json',
              responseJsonSchema: input.jsonSchema,
              automaticContinuation: false,
              httpOptions: {
                timeout: input.timeoutMs ?? LLM_REQUEST_TIMEOUT_MS,
                retryOptions: { attempts: 1 },
                fetch: fetchWithoutRedirects,
              },
            },
          }),
      })
      const meta = res.usageMetadata
      const usage = {
        promptTokens: meta?.promptTokenCount,
        completionTokens:
          meta?.candidatesTokenCount === undefined && meta?.thoughtsTokenCount === undefined
            ? undefined
            : (meta?.candidatesTokenCount ?? 0) + (meta?.thoughtsTokenCount ?? 0),
      }
      const candidate = res.candidates?.[0]
      const finish = candidate?.finishReason
      if (finish === 'MAX_TOKENS') throw new LlmOutputTruncatedError(usage)
      if ((finish && finish !== 'STOP') || candidate?.continuationToken) {
        throw new LlmRequestError(424, 'LLM_INVALID_RESPONSE', usage)
      }
      // Read only text parts. The SDK accessor can log response metadata for non-text parts.
      const content = candidate?.content?.parts
        ?.filter((part) => !part.thought && typeof part.text === 'string')
        .map((part) => part.text)
        .join('')
      if (!content) throw new LlmRequestError(424, 'LLM_INVALID_RESPONSE', usage)
      return { content, ...usage }
    },
  }
}
