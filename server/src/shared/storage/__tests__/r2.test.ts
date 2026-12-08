import { Readable } from 'node:stream'
import type { S3ClientConfig } from '@aws-sdk/client-s3'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { buildAudioKey, deleteAudio, listAudioObjects, objectExists, uploadAudio } from '../r2.js'

vi.mock('@/config/env.config.js', () => ({
  env: {
    R2_ACCOUNT_ID: 'test',
    R2_ACCESS_KEY_ID: 'test',
    R2_SECRET_ACCESS_KEY: 'test',
    R2_BUCKET: 'bucket',
    R2_PUBLIC_URL: 'https://audio.example.test',
  },
}))

const http = vi.hoisted(() => ({ handle: vi.fn() }))

// 保留真正的 AWS SDK（含 XML 解析），只把網路層換成假回應
vi.mock('@aws-sdk/client-s3', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@aws-sdk/client-s3')>()
  class S3Client extends actual.S3Client {
    constructor(config: S3ClientConfig) {
      super({ ...config, requestHandler: http })
    }
  }
  return { ...actual, S3Client }
})

function respond(statusCode: number, xml = '') {
  return {
    response: {
      statusCode,
      headers: { 'content-type': 'application/xml' },
      body: Readable.from([Buffer.from(xml)]),
    },
  }
}

function listPage(keys: string[], nextToken?: string): string {
  const contents = keys.map((key) => `<Contents><Key>${key}</Key><Size>12</Size></Contents>`)
  const next = nextToken ? `<NextContinuationToken>${nextToken}</NextContinuationToken>` : ''
  return `<?xml version="1.0" encoding="UTF-8"?><ListBucketResult><IsTruncated>${Boolean(nextToken)}</IsTruncated>${next}${contents.join('')}</ListBucketResult>`
}

beforeEach(() => {
  http.handle.mockReset()
})

describe('listAudioObjects', () => {
  it('parses the XML listing and follows the continuation token', async () => {
    http.handle
      .mockResolvedValueOnce(respond(200, listPage(['audio/lemma/de/a&amp;b.mp3'], 'page-2')))
      .mockResolvedValueOnce(respond(200, listPage(['audio/lemma/de/c.mp3'])))

    const objects: { key: string; size: number }[] = []
    for await (const object of listAudioObjects()) objects.push(object)

    expect(objects).toEqual([
      { key: 'audio/lemma/de/a&b.mp3', size: 12 },
      { key: 'audio/lemma/de/c.mp3', size: 12 },
    ])
    expect(http.handle).toHaveBeenCalledTimes(2)
  })
})

describe('objectExists', () => {
  it('is true for a stored object and false for a missing one', async () => {
    http.handle.mockResolvedValueOnce(respond(200)).mockResolvedValueOnce(respond(404))

    expect(await objectExists('audio/lemma/de/a.mp3')).toBe(true)
    expect(await objectExists('audio/lemma/de/b.mp3')).toBe(false)
  })

  it('surfaces other errors from the XML error body', async () => {
    http.handle.mockResolvedValue(
      respond(403, '<Error><Code>AccessDenied</Code><Message>Denied</Message></Error>'),
    )

    await expect(objectExists('audio/lemma/de/a.mp3')).rejects.toMatchObject({
      $metadata: { httpStatusCode: 403 },
    })
  })
})

describe('uploadAudio and deleteAudio', () => {
  it('puts the object with its headers and returns the public URL', async () => {
    http.handle.mockResolvedValueOnce(respond(200))

    const url = await uploadAudio('audio/lemma/de/a.mp3', Buffer.from('mp3'), { lang: 'de' })

    expect(url).toBe('https://audio.example.test/audio/lemma/de/a.mp3')
    expect(http.handle.mock.calls[0]?.[0]).toMatchObject({
      method: 'PUT',
      path: '/audio/lemma/de/a.mp3',
      headers: {
        'content-type': 'audio/mpeg',
        'content-length': '3',
        'cache-control': 'public, max-age=31536000, immutable',
        'x-amz-meta-lang': 'de',
      },
    })
  })

  it('deletes the object by key', async () => {
    http.handle.mockResolvedValueOnce(respond(204))

    await deleteAudio('audio/lemma/de/a.mp3')

    expect(http.handle.mock.calls[0]?.[0]).toMatchObject({
      method: 'DELETE',
      path: '/audio/lemma/de/a.mp3',
    })
  })
})

describe('buildAudioKey', () => {
  const hash = '[0-9a-f]{64}'

  // Audio is cached for a year, so a new voice must not reuse the keys of the old one.
  it('puts the voice of Portugal in Portuguese keys', () => {
    expect(buildAudioKey('lemma', 'pt', 'o gato')).toMatch(
      new RegExp(`^audio/lemma/pt/pt-PT/${hash}\\.mp3$`),
    )
  })

  it('leaves the keys of other languages as they were', () => {
    expect(buildAudioKey('example', 'de', 'Hallo')).toMatch(
      new RegExp(`^audio/example/de/${hash}\\.mp3$`),
    )
  })
})
