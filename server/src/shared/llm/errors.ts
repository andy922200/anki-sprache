import type { LlmProvider } from '@/generated/prisma/client.js'

const LLM_ERROR_CODES = [
  'LLM_PROVIDER_NOT_SET',
  'LLM_RATE_LIMITED',
  'LLM_API_KEY_INVALID',
  'LLM_QUOTA_EXCEEDED',
  'LLM_UPSTREAM_ERROR',
  'LLM_INVALID_RESPONSE',
  'EXAMPLES_GENERATION_IN_PROGRESS',
  'EXAMPLES_ACCESS_DENIED',
  'MANAGED_LLM_NOT_CONFIGURED',
  'MANAGED_LLM_INITIALIZATION_FAILED',
  'MANAGED_LLM_DAILY_LIMIT_REACHED',
  'MANAGED_LLM_SAFETY_UNAVAILABLE',
] as const
export type LlmErrorCode = (typeof LLM_ERROR_CODES)[number]

export interface LlmUsage {
  promptTokens?: number
  completionTokens?: number
}

export class LlmRequestError extends Error {
  constructor(
    readonly statusCode: number,
    readonly code: LlmErrorCode,
    readonly usage?: LlmUsage,
    readonly retryable = false,
  ) {
    super(code)
    this.name = 'LlmRequestError'
  }
}

export class ManagedLlmError extends LlmRequestError {
  constructor(code: Extract<LlmErrorCode, `MANAGED_LLM_${string}`>) {
    super(424, code)
    this.name = 'ManagedLlmError'
  }
}

export class LlmOutputTruncatedError extends LlmRequestError {
  constructor(usage?: LlmUsage) {
    super(424, 'LLM_INVALID_RESPONSE', usage)
    this.name = 'LlmOutputTruncatedError'
  }
}

const TEMPORARY_STATUS = new Set([408, 409, 500, 502, 503, 504, 529])
const NETWORK_CODES = new Set([
  'ETIMEDOUT',
  'ECONNRESET',
  'EAI_AGAIN',
  'ECONNREFUSED',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_SOCKET',
])
const QUOTA_CODES = new Set([
  'insufficient_quota',
  'credit_balance_exhausted',
  'api_key_spend_limit_exceeded',
  'project_spend_limit_exceeded',
  'organization_spend_limit_exceeded',
  'billing_hard_limit_reached',
])
const THROTTLE_CODES = new Set(['rate_limit_exceeded', 'rate_limit_error', 'slow_down'])

function googleThrottle(message: unknown): 'quota' | 'temporary' | undefined {
  if (typeof message !== 'string') return
  try {
    const body = JSON.parse(message)
    const details: unknown = body?.error?.details
    if (!Array.isArray(details)) return
    let transient = false
    for (const detail of details) {
      if (
        detail?.['@type'] === 'type.googleapis.com/google.rpc.QuotaFailure' &&
        Array.isArray(detail.violations)
      ) {
        for (const violation of detail.violations) {
          const id: unknown = violation?.quotaId
          if (
            violation?.quotaValue === '0' ||
            violation?.quotaValue === 0 ||
            (typeof id === 'string' && /perday|perprojectperday|daily/i.test(id))
          )
            return 'quota'
          if (typeof id === 'string' && /perminute|persecond/i.test(id)) transient = true
        }
      }
      if (
        detail?.['@type'] === 'type.googleapis.com/google.rpc.RetryInfo' &&
        typeof detail.retryDelay === 'string' &&
        /^\d+(\.\d+)?s$/.test(detail.retryDelay) &&
        Number.parseFloat(detail.retryDelay) <= 60
      )
        transient = true
    }
    if (transient) return 'temporary'
  } catch {
    // An unrecognized payload is never used as a reason to retry.
  }
}

export function toLlmRequestError(err: unknown, provider?: LlmProvider): LlmRequestError {
  if (err instanceof LlmRequestError) return err
  const e = err as {
    status?: number
    name?: string
    code?: string
    cause?: { code?: string }
    error?: { code?: string; type?: string; error?: { type?: string } }
    message?: string
  } | null
  const status = e?.status
  if (status === 401 || status === 403) return new LlmRequestError(424, 'LLM_API_KEY_INVALID')
  if (status === 402) return new LlmRequestError(424, 'LLM_QUOTA_EXCEEDED')
  if (status === 429) {
    const codes = [e?.code, e?.error?.code, e?.error?.type, e?.error?.error?.type]
    const google = provider === 'GOOGLE' ? googleThrottle(e?.message) : undefined
    if (google === 'quota' || codes.some((code) => code && QUOTA_CODES.has(code))) {
      return new LlmRequestError(424, 'LLM_QUOTA_EXCEEDED')
    }
    return new LlmRequestError(
      424,
      'LLM_RATE_LIMITED',
      undefined,
      google === 'temporary' || codes.some((code) => !!code && THROTTLE_CODES.has(code)),
    )
  }
  const retryable =
    (status !== undefined && TEMPORARY_STATUS.has(status)) ||
    e?.name === 'APIConnectionError' ||
    e?.name === 'APIConnectionTimeoutError' ||
    e?.name === 'TimeoutError' ||
    e?.name === 'AbortError' ||
    [e?.code, e?.cause?.code].some((code) => !!code && NETWORK_CODES.has(code))
  return new LlmRequestError(424, 'LLM_UPSTREAM_ERROR', undefined, retryable)
}

export function safeLlmErrorCode(value: unknown): LlmErrorCode | null {
  if (typeof value !== 'string') return null
  return LLM_ERROR_CODES.find((code) => code === value) ?? 'LLM_UPSTREAM_ERROR'
}
