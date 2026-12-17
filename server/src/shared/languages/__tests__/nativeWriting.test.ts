import { describe, expect, it } from 'vitest'
import { isOffNativeWriting } from '../nativeWriting.js'

describe('isOffNativeWriting (zh-TW)', () => {
  it.each([
    '你住喺邊度？',
    '你幾多歲？',
    '太陽係黃色嘅。',
    '我有一架黃色嘅車。',
    '佢冇食飯',
    '唔該晒',
  ])('finds Cantonese in %s', (text) => {
    expect(isOffNativeWriting('zh-TW', text)).toBe(true)
  })

  it.each([
    '你住在哪裡？',
    '你今年幾歲？',
    '太陽是黃色的。',
    '他們的關係非常牢固。', // "係" in 關係 is Mandarin
    '她有一架鋼琴。', // "一架" is Mandarin for a piano or a plane
    '他和我同齡。',
  ])('keeps %s', (text) => {
    expect(isOffNativeWriting('zh-TW', text)).toBe(false)
  })
})

describe('isOffNativeWriting (other languages)', () => {
  it('has no rules for them', () => {
    expect(isOffNativeWriting('en-US', 'She lives where?')).toBe(false)
    expect(isOffNativeWriting('en-US', '你住喺邊度？')).toBe(false)
  })
})
