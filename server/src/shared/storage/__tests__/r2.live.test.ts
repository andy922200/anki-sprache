import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

// 實際連 R2：寫入一個 verify/ 開頭的物件後刪除。預設跳過，用 `pnpm test:r2` 執行。
describe.skipIf(process.env.R2_LIVE !== '1')('R2 live', () => {
  const prefix = 'verify/'
  const key = `${prefix}${randomUUID()}.mp3`
  const body = Buffer.from('anki-sprache r2 live test')
  let r2: typeof import('../r2.js') | undefined

  async function listedObjects() {
    const objects: { key: string; size: number }[] = []
    for await (const object of r2?.listAudioObjects(prefix) ?? []) objects.push(object)
    return objects
  }

  beforeAll(async () => {
    // 正式桶沒有 -dev 後綴：寧可拒絕執行，也不寫入正式桶
    if (!process.env.R2_BUCKET?.endsWith('-dev')) {
      throw new Error('R2_BUCKET 必須以 -dev 結尾，拒絕寫入')
    }
    // r2.js 匯入時就會校驗環境變數，所以延到確定要執行才載入
    r2 = await import('../r2.js')
  })

  // 中途失敗也要清掉；刪除不存在的物件不會出錯
  afterAll(async () => {
    await r2?.deleteAudio(key)
  })

  it('uploads, finds, lists and deletes one object', async () => {
    if (!r2) throw new Error('r2 module not loaded')
    expect(await r2.objectExists(key)).toBe(false)

    const url = await r2.uploadAudio(key, body, { text: encodeURIComponent('maçã'), lang: 'pt' })

    expect(url).toBe(r2.publicUrlFor(key))
    expect(await r2.objectExists(key)).toBe(true)
    expect(await listedObjects()).toContainEqual({ key, size: body.length })

    await r2.deleteAudio(key)

    expect(await r2.objectExists(key)).toBe(false)
    expect(await listedObjects()).not.toContainEqual({ key, size: body.length })
  }, 30000)
})
