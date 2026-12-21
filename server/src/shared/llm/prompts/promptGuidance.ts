export function progressiveExamples(cefr: string): string {
  return `Example 1: simple, natural, and clearly shows the intended sense. Example 2: natural syntax, context, or pragmatic use appropriate to target CEFR ${cefr}.`
}

export function faithfulTranslationRule(nativeLanguageCode: string): string {
  const variety =
    nativeLanguageCode === 'zh-TW'
      ? ' Use natural Taiwanese Traditional Chinese and familiar Taiwan wording.'
      : ''
  return `Keep the word sense consistent across examples. Preserve who does what to whom, meaning, tone, and intent; avoid adding details or dropping key information.${variety}`
}
