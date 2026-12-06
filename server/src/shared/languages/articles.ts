import type { Gender } from '@/generated/prisma/client.js'

// German stores the article itself in `Gender`; the Romance languages store masculine/feminine.
// A language missing here has no article (or none we show), so cards, audio and the UI skip it.
const ARTICLES: Record<string, Partial<Record<Gender, string>>> = {
  de: { DER: 'der', DIE: 'die', DAS: 'das' },
  pt: { MASCULINE: 'o', FEMININE: 'a' },
  fr: { MASCULINE: 'le', FEMININE: 'la' },
  es: { MASCULINE: 'el', FEMININE: 'la' },
}

/** The definite article shown with a lemma and spoken before it in its audio. */
export function genderArticle(languageCode: string, gender: Gender | null): string | null {
  if (!gender) return null
  return ARTICLES[languageCode]?.[gender] ?? null
}
