import fp from 'fastify-plugin'
import {
  hasZodFastifySchemaValidationErrors,
  isResponseSerializationError,
} from 'fastify-type-provider-zod'
import { isDev } from '@/config/env.config.js'
import { LlmRequestError } from '@/shared/llm/errors.js'

export default fp(async (app) => {
  app.setErrorHandler((error, req, reply) => {
    if (hasZodFastifySchemaValidationErrors(error)) {
      return reply.status(400).send({
        error: 'ValidationError',
        message: 'Invalid request payload',
        issues: error.validation,
      })
    }

    if (isResponseSerializationError(error)) {
      req.log.error(
        { err: error, issues: error.cause?.issues },
        'Response serialization failed',
      )
      return reply.status(500).send({
        error: 'ResponseSerializationError',
        message: isDev ? error.message : 'Response serialization failed',
        issues: isDev ? error.cause?.issues : undefined,
      })
    }

    const anyErr = error as {
      statusCode?: number
      code?: string
      name?: string
      message?: string
    }

    // findUniqueOrThrow / update on a missing row
    if (anyErr.code === 'P2025') {
      return reply.status(404).send({ error: 'NotFound', message: 'Resource not found' })
    }

    if (typeof anyErr.statusCode === 'number') {
      if (anyErr.statusCode >= 500) {
        req.log.error({ err: error }, 'Request failed')
        return reply.status(anyErr.statusCode).send({
          error: anyErr.name || 'Error',
          message: isDev ? (anyErr.message ?? 'Error') : 'Something went wrong',
        })
      }
      if (error instanceof LlmRequestError) {
        // Only name / status / message: a provider SDK error can carry request details.
        const cause = error.cause as
          | { name?: string; status?: number; message?: string }
          | undefined
        req.log.warn(
          {
            code: error.message,
            cause: cause && {
              name: cause.name,
              status: cause.status,
              message: cause.message?.slice(0, 300),
            },
          },
          'LLM request failed',
        )
      }
      return reply.status(anyErr.statusCode).send({
        error: anyErr.name || 'Error',
        message: anyErr.message ?? 'Error',
      })
    }

    req.log.error({ err: error }, 'Unhandled error')
    return reply.status(500).send({
      error: 'InternalServerError',
      message: isDev ? (anyErr.message ?? 'error') : 'Something went wrong',
    })
  })

  app.setNotFoundHandler((req, reply) => {
    reply.status(404).send({
      error: 'NotFound',
      message: `Route ${req.method} ${req.url} not found`,
    })
  })
})
