import { describe, expect, it } from 'vitest'

import { LlmOutputTruncatedError, LlmRequestError, toLlmRequestError } from '../errors.js'

describe('toLlmRequestError', () => {
  it('reports a cut-off reply as an unusable response, not as a provider outage', () => {
    const cause = new LlmOutputTruncatedError()

    const err = toLlmRequestError(cause)

    expect(err).toBeInstanceOf(LlmRequestError)
    expect(err).toMatchObject({ statusCode: 424, message: 'LLM_INVALID_RESPONSE' })
    expect(err.cause).toBeUndefined()
  })

  it('still reports other errors as a provider error', () => {
    expect(toLlmRequestError(new Error('boom'))).toMatchObject({
      statusCode: 424,
      message: 'LLM_UPSTREAM_ERROR',
    })
  })
})
