import type { PartOfSpeech } from '@/generated/prisma/enums.js'

// In these languages an adjective or interjection ending in -o / -a is one word said in two
// genders ("obrigado" / "obrigada"). Nouns are left out: "porto" and "porta" are different words.
const LANGUAGES_WITH_O_A_FORMS = new Set(['pt-PT', 'es-ES'])
export const PARTS_OF_SPEECH_WITH_GENDER_FORMS: PartOfSpeech[] = ['ADJECTIVE', 'INTERJECTION']

export function hasGenderForms(languageCode: string): boolean {
  return LANGUAGES_WITH_O_A_FORMS.has(languageCode)
}

/** The same word in the other gender, or null when the word has no such pair. */
export function otherGenderForm(
  languageCode: string,
  lemma: string,
  partOfSpeech: PartOfSpeech | null | undefined,
): string | null {
  if (!hasGenderForms(languageCode)) return null
  if (!partOfSpeech || !PARTS_OF_SPEECH_WITH_GENDER_FORMS.includes(partOfSpeech)) return null
  const parts = /^(.{2,})([oa])$/.exec(lemma)
  return parts ? `${parts[1]}${parts[2] === 'o' ? 'a' : 'o'}` : null
}
