// A model writes the IPA of a word from memory, and gets it wrong now and then ("comboio" came
// back as /kõˈbojlu/). Nothing here knows the right answer, so it does two cheaper things per
// language: put the notation in the one form the deck uses, and drop an IPA that has a consonant
// the spelling does not contain. Vowels are not checked; a wrong vowel gets through.

const IPA_SOUND = /[a-zæçðøħŋœɐ-ʯβθχ]/u
const IPA_NOTATION =
  /^(?:[a-zæçðøħŋœɐ-ʯβθχʰʱʲʷˠˤ˞ːˑˈˌ˥˦˧˨˩ᵝᶣⁿˡᵐᵑᶿᶬᶮᵊʼʽ↗↘‿|‖. ]|[\u0300\u0301\u0302\u0303\u0304\u0306\u0308\u030A\u030B\u030C\u030F\u0318-\u0320\u0324-\u0330\u0334-\u033A\u033C\u033D\u0346\u0348\u0349\u035C\u0361])+$/u

function isIpaNotation(ipa: string): boolean {
  if (!ipa.startsWith('/') || !ipa.endsWith('/')) return false
  const body = ipa.slice(1, -1).normalize('NFD')
  return IPA_SOUND.test(body) && IPA_NOTATION.test(body) && !/(?:^|[ .|‖ˈˌ])\p{Mark}/u.test(body)
}

const stripMarks = (text: string): string => text.normalize('NFD').replace(/\p{M}/gu, '')

// Each consonant symbol with the letters that can produce it in European Portuguese. An IPA with
// a symbol none of whose letters is in the word cannot be the word's.
const PORTUGUESE_LETTERS_FOR: Record<string, RegExp> = {
  b: /b/,
  d: /d/,
  f: /[fp]/, // "ph"
  k: /[cqkx]/,
  l: /l/,
  m: /m/,
  n: /n/,
  p: /p/,
  s: /[scxz]/,
  t: /t/,
  v: /[vw]/,
  z: /[szx]/,
  ɡ: /g/,
  ɲ: /n/,
  ɾ: /r/,
  ʁ: /r/,
  ʃ: /[scxz]/,
  ʎ: /l/,
  ʒ: /[jgsz]/,
}

// What the deck's IPA looks like, from the Wiktionary entries the Portuguese cards were set to:
// phonemic /ɡ l/, no syllable dots. A model uses the phonetic [ɣ ɫ] or a keyboard g.
function normalizePortugueseIpa(ipa: string): string {
  return ipa.replace(/ɣ|g/g, 'ɡ').replace(/ɫ/g, 'l').replace(/\./g, '')
}

// "ç" loses its cedilla in stripMarks and so counts as "c".
function hasImpossiblePortugueseConsonant(lemma: string, ipa: string): boolean {
  const letters = stripMarks(lemma.toLowerCase())
  return [...new Set(ipa)].some((symbol) => {
    const allowed = PORTUGUESE_LETTERS_FOR[symbol]
    return allowed !== undefined && !allowed.test(letters)
  })
}

const IPA_RULES: Record<
  string,
  { normalize: (ipa: string) => string; isImpossible: (lemma: string, ipa: string) => boolean }
> = {
  'pt-PT': { normalize: normalizePortugueseIpa, isImpossible: hasImpossiblePortugueseConsonant },
}

/**
 * The IPA as the deck writes it, or null when it cannot belong to the word. Takes an IPA that is
 * already wrapped in /…/. Languages without additional rules use the common notation check.
 */
export function refineIpa(languageCode: string, lemma: string, ipa: string | null): string | null {
  if (!ipa || !isIpaNotation(ipa)) return null
  const rules = IPA_RULES[languageCode]
  if (!rules) return ipa
  const normalized = rules.normalize(ipa)
  return rules.isImpossible(lemma, normalized) || !isIpaNotation(normalized) ? null : normalized
}
