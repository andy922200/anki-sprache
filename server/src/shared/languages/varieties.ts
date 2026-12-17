// Which variety of a language is taught, where the LLM would otherwise pick one on its own.
// It has to match the TTS voice, or a card's words and IPA differ from what is heard.
//
// The rule goes into every prompt, but a model does not always follow it, so `isOffVariety` is
// the check that keeps the other variety out of the deck.

// Words only Brazil uses, in the singular and plural, matched as whole words.
const BRAZILIAN_WORDS =
  /(?<!\p{L})(?:ônibus|banheiros?|celulares|celular|geladeiras?|trem|trens|sucos?|sorvetes?|xícaras?|mamadeiras?|açougues?|bondes?|aeromoças?|gramados?|ruins|ruim|tô|café\s+da\s+manhã)(?!\p{L})/iu
// "estou comendo": Brazil builds the progressive on the gerund, Portugal on "a" + infinitive.
const PROGRESSIVE_WITH_GERUND =
  /(?<!\p{L})(?:estar|estou|estás|está|estamos|estais|estão|estava|estavas|estávamos|estavam|estive|estiveste|esteve|estivemos|estiveram|estarei|estará|estaremos|estarão|estando)\s+(\p{L}+(?:ando|endo|indo))(?!\p{L})/giu
// Adjectives that end like a gerund.
const NOT_A_GERUND = new Set(['lindo', 'brando', 'blando', 'estupendo', 'horrendo', 'tremendo'])

const isBrazilian = (text: string): boolean =>
  BRAZILIAN_WORDS.test(text) ||
  [...text.matchAll(PROGRESSIVE_WITH_GERUND)].some(
    (match) => !NOT_A_GERUND.has(match[1]!.toLowerCase()),
  )

const VARIETIES: Record<
  string,
  { name: string; rule: string; isOffVariety: (text: string) => boolean }
> = {
  'pt-PT': {
    name: 'European Portuguese',
    rule:
      'Use the vocabulary, spelling, grammar and IPA pronunciation of Portugal, not Brazil (e.g. "autocarro", never "ônibus"). ' +
      'Never use Brazilian words such as "banheiro" ("casa de banho"), "celular" ("telemóvel"), "geladeira" ("frigorífico"), ' +
      '"trem" ("comboio"), "suco" ("sumo"), "sorvete" ("gelado"), "café da manhã" ("pequeno-almoço"). ' +
      'Write the progressive as "estar a" + infinitive ("estou a comer"), never with the gerund ("estou comendo"). ' +
      'Transcribe IPA as spoken in Lisbon: reduced unstressed vowels (ɨ, ɐ) and no /tʃ/ or /dʒ/ before "i".',
    isOffVariety: isBrazilian,
  },
}

/** What a prompt calls the target language, and the line that pins its variety down. */
export function targetLanguageForPrompt(languageCode: string, languageName: string) {
  const variety = VARIETIES[languageCode]
  return {
    name: variety?.name ?? languageName,
    varietyLine: variety ? `\n${variety.rule}` : '',
  }
}

/** Whether a word or sentence is in a variety other than the one taught for this language. */
export function isOffVariety(languageCode: string, text: string): boolean {
  return VARIETIES[languageCode]?.isOffVariety(text) ?? false
}
