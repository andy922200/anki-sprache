// Which variety of a language is taught, where the LLM would otherwise pick one on its own.
// It has to match the TTS voice, or a card's words and IPA differ from what is heard.
const VARIETIES: Record<string, { name: string; rule: string }> = {
  pt: {
    name: 'European Portuguese',
    rule: 'Use the vocabulary, spelling, grammar and IPA pronunciation of Portugal, not Brazil (e.g. "autocarro", never "ônibus").',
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
