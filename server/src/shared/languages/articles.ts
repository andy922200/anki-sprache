import type { Gender } from '@/generated/prisma/client.js'

// `Gender` is grammatical gender, the same for every language; each language maps it to its own article.
// A language missing here has no article (or none we show), so cards, audio and the UI skip it.
const ARTICLES: Record<string, Partial<Record<Gender, string>>> = {
  'de-DE': { MASCULINE: 'der', FEMININE: 'die', NEUTER: 'das' },
  'pt-PT': { MASCULINE: 'o', FEMININE: 'a' },
  'fr-FR': { MASCULINE: 'le', FEMININE: 'la' },
  'es-ES': { MASCULINE: 'el', FEMININE: 'la' },
}

const FRENCH_ELIDED_ARTICLE = "l'"

// French nouns that start with an aspirated h and so keep le/la ("le haricot", not "l'haricot"),
// written without accents. Every other h is mute and elides ("l'homme", "l'heure").
const FRENCH_ASPIRATED_H = new Set([
  'haie',
  'hache',
  'halte',
  'hamac',
  'hamster',
  'hanche',
  'handicap',
  'hangar',
  'hareng',
  'harem',
  'harpe',
  'hasard',
  'hate',
  'haricot',
  'haut',
  'hauteur',
  'heron',
  'heros',
  'herisson',
  'hetre',
  'heurt',
  'hibou',
  'hockey',
  'homard',
  'honte',
  'hurlement',
  'hussard',
  'hutte',
])

function withoutAccents(text: string): string {
  return text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase()
}

// Before a vowel sound le/la lose their vowel ("l'eau"). `y` is left out: it is a consonant sound in
// "yaourt" ("le yaourt").
function elidesInFrench(lemma: string): boolean {
  const plain = withoutAccents(lemma)
  if (/^[aeiouœæ]/.test(plain)) return true
  return plain.startsWith('h') && !FRENCH_ASPIRATED_H.has(plain)
}

/** The definite article shown with a lemma and spoken before it in its audio. */
export function genderArticle(
  languageCode: string,
  gender: Gender | null,
  lemma: string,
): string | null {
  if (!gender) return null
  const article = ARTICLES[languageCode]?.[gender] ?? null
  if (article && languageCode === 'fr-FR' && elidesInFrench(lemma)) return FRENCH_ELIDED_ARTICLE
  return article
}

/** An article and its lemma as written: "der Zug", but "l'eau" with no space after an apostrophe. */
export function withArticle(article: string | null, lemma: string): string {
  if (!article) return lemma
  return article.endsWith("'") ? `${article}${lemma}` : `${article} ${lemma}`
}
