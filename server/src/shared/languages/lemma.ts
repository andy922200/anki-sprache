const LATIN_LETTER = /^(?=\p{Letter})\p{Script_Extensions=Latin}$/u
const JAPANESE_LETTER =
  /^(?=\p{Letter})(?:\p{Script_Extensions=Han}|\p{Script_Extensions=Hiragana}|\p{Script_Extensions=Katakana})$/u
const COMMON_MARK = /^(?=\p{Mark})\p{Script_Extensions=Inherited}$/u
const LATIN_MARK = /^(?=\p{Mark})\p{Script_Extensions=Latin}$/u
const KANA_MARK = /^(?=\p{Mark})(?:\p{Script_Extensions=Hiragana}|\p{Script_Extensions=Katakana})$/u
const SEPARATOR = /^[ .’'\-‐‑·]$/u
const JAPANESE_ABBREVIATION = /^[A-Z][A-Z0-9]*(?:[ .-][A-Z0-9]+)*\.?$/
const LATIN_LANGUAGES = new Set(['pt-PT', 'de-DE', 'en-US', 'fr-FR', 'es-ES'])

export function isGeneratedLemmaForm(language: string, lemma: string, numeral: boolean): boolean {
  const japanese = language === 'ja-JP'
  if (!japanese && !LATIN_LANGUAGES.has(language)) return true
  if ((japanese ? /^[0-9０-９]+$/u : /^[0-9]+$/).test(lemma)) return numeral

  let hasLetter = false
  let hasJapaneseLetter = false
  let canAttachMark = false
  for (const char of lemma) {
    if (/\p{Default_Ignorable_Code_Point}/u.test(char)) return false
    const japaneseLetter = japanese && JAPANESE_LETTER.test(char)
    if (LATIN_LETTER.test(char) || japaneseLetter) {
      hasLetter = true
      hasJapaneseLetter ||= japaneseLetter
      canAttachMark = true
      continue
    }
    if (
      canAttachMark &&
      (COMMON_MARK.test(char) || LATIN_MARK.test(char) || (japanese && KANA_MARK.test(char)))
    )
      continue
    if (SEPARATOR.test(char) || /[0-9]/.test(char) || (japanese && /[０-９・]/u.test(char))) {
      canAttachMark = false
      continue
    }
    return false
  }
  return hasLetter && (!japanese || hasJapaneseLetter || JAPANESE_ABBREVIATION.test(lemma))
}

export function capitalizeGermanNoun(lemma: string): string {
  // Mixed case, abbreviations, multiword names and significant internal punctuation
  // are outside the unambiguous lower-case dictionary forms this repairs.
  if (!/^[\p{Ll}\p{M}]+(?:[‐‑-][\p{Ll}\p{M}]+)*$/u.test(lemma)) return lemma
  const first = [...lemma][0]!
  const upper = first.toUpperCase()
  return [...upper].length === 1 ? upper + lemma.slice(first.length) : lemma
}

type GermanEntry = { lemma: string; pos?: string | null | undefined }

function germanEntryKey({ lemma, pos }: GermanEntry): string {
  return JSON.stringify([pos === 'NOUN' ? lemma.toLocaleLowerCase('de-DE') : lemma, pos ?? null])
}

// The inputs have passed the generation schemas. This key is for matching the current request
// only. The caller must use the entry's original normalized lemma for all card lookups and writes.
export function matchGermanEntries(
  candidates: readonly GermanEntry[],
  consumed = new Set<string>(),
) {
  const slots = new Map<string, number | null>()
  for (const [index, candidate] of candidates.entries()) {
    const key = germanEntryKey(candidate)
    slots.set(key, slots.has(key) ? null : index)
  }

  return (entry: GermanEntry): number | null => {
    const key = germanEntryKey(entry)
    const index = slots.get(key)
    if (index == null || consumed.has(key)) return null
    consumed.add(key)
    return index
  }
}
