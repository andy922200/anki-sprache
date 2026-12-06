import type { Gender } from '@/generated/prisma/client.js'

// `Gender` is grammatical gender, the same for every language; each language maps it to its own article.
// A language missing here has no article (or none we show), so cards, audio and the UI skip it.
const ARTICLES: Record<string, Partial<Record<Gender, string>>> = {
  de: { MASCULINE: 'der', FEMININE: 'die', NEUTER: 'das' },
  pt: { MASCULINE: 'o', FEMININE: 'a' },
  fr: { MASCULINE: 'le', FEMININE: 'la' },
  es: { MASCULINE: 'el', FEMININE: 'la' },
}

/** The definite article shown with a lemma and spoken before it in its audio. */
export function genderArticle(languageCode: string, gender: Gender | null): string | null {
  if (!gender) return null
  return ARTICLES[languageCode]?.[gender] ?? null
}
