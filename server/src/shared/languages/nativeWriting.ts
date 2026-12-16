// Translations are asked for in the learner's own language, and a model sometimes writes another
// variety of it: for Chinese, Cantonese ("你住喺邊度？", "太陽係黃色嘅") instead of the Traditional
// Chinese of Taiwan. `isOffNativeWriting` finds that, so the translation is not saved.
//
// Only characters and words Mandarin does not use, so a Mandarin sentence is not dropped by
// mistake. "係" counts unless it is the one in "關係", "聯係" and "體係".
const CANTONESE = /[喺嘅咗冇哋啲佢睇嚟乜嘢嗰啱咁唔咩]|幾多|(?<![關聯體])係/u

const OFF_NATIVE_WRITING: Record<string, RegExp> = {
  'zh-TW': CANTONESE,
}

/** Whether a translation is written in a variety other than the one taught for this native language. */
export function isOffNativeWriting(nativeLanguageCode: string, text: string): boolean {
  return OFF_NATIVE_WRITING[nativeLanguageCode]?.test(text) ?? false
}
