import { z } from 'zod'
import {
  EXAMPLES_PER_LEVEL_MAX,
  EXAMPLES_PER_LEVEL_TARGET,
  SENTENCE_MAX_LENGTH,
} from '@/config/limits.config.js'
import { Gender, PartOfSpeech } from '@/generated/prisma/enums.js'
import { hasGenderForms } from '@/shared/languages/genderForms.js'
import { refineIpa } from '@/shared/languages/ipa.js'
import { capitalizeGermanNoun, isGeneratedLemmaForm } from '@/shared/languages/lemma.js'
import { isOffNativeWriting } from '@/shared/languages/nativeWriting.js'
import { isOffVariety, targetLanguageForPrompt } from '@/shared/languages/varieties.js'
import { LLM_REQUEST_TIMEOUT_MS } from '@/shared/llm/limits.js'
import { genderSchema, partOfSpeechSchema } from '@/shared/schemas/enums.js'
import { faithfulTranslationRule, progressiveExamples } from './promptGuidance.js'

// Per-language convention for how an LLM-emitted lemma should look.
// Adding a new language = appending one entry below; the factory functions
// below pick the right entry from `targetLanguageCode`.
type LemmaConvention = {
  // Captures (article, nounBody) from a dictionary form like "die Stadt".
  // null → no article convention; lemma is left untouched.
  articlePattern: RegExp | null
  // Maps the captured article to a Gender enum value. null → we still strip the
  // article from the lemma but leave gender unset (no representable value yet).
  toGender: ((article: string) => Gender | null) | null
  // Single bullet injected under the prompt's "Rules" section.
  promptRule: string | null
}

const NO_CONVENTION: LemmaConvention = {
  articlePattern: null,
  toGender: null,
  promptRule: null,
}

const LEMMA_CONVENTIONS: Record<string, LemmaConvention> = {
  'de-DE': {
    articlePattern: /^(der|die|das)\s+(.+)$/i,
    toGender: (a) => {
      const article = a.toLowerCase()
      return article === 'der' ? 'MASCULINE' : article === 'die' ? 'FEMININE' : 'NEUTER'
    },
    promptRule:
      'German nouns: lemma is ONLY the noun itself (capitalized), with NO article. ' +
      'The gender goes in "gender" as MASCULINE (der), FEMININE (die) or NEUTER (das).\n' +
      '  Correct: { "lemma": "Stadt", "pos": "NOUN", "gender": "FEMININE" }\n' +
      '  Wrong:   { "lemma": "die Stadt", "pos": "NOUN", "gender": "FEMININE" }\n' +
      '  Wrong:   { "lemma": "Die Stadt", "pos": "NOUN", "gender": null }',
  },
  'pt-PT': {
    articlePattern: /^(o|a)\s+(.+)$/i,
    toGender: (a) => (a.toLowerCase() === 'o' ? 'MASCULINE' : 'FEMININE'),
    promptRule:
      'Portuguese nouns: lemma is ONLY the noun itself (lowercase), with NO article. ' +
      'The gender goes in "gender" as MASCULINE (o) or FEMININE (a).\n' +
      '  Correct: { "lemma": "palavra", "pos": "NOUN", "gender": "FEMININE" }\n' +
      '  Wrong:   { "lemma": "a palavra", "pos": "NOUN", "gender": "FEMININE" }',
  },
  'fr-FR': {
    // "l'" has no gender of its own, so the LLM's `gender` field is all we have for it.
    articlePattern: /^(le|la|l['’])(?:\s+|(?<=['’]))(.+)$/i,
    toGender: (a) => {
      const article = a.toLowerCase()
      return article === 'le' ? 'MASCULINE' : article === 'la' ? 'FEMININE' : null
    },
    promptRule:
      "French nouns: lemma is ONLY the noun itself (lowercase), with NO article, not even l'. " +
      'The gender goes in "gender" as MASCULINE (le) or FEMININE (la).\n' +
      '  Correct: { "lemma": "maison", "pos": "NOUN", "gender": "FEMININE" }\n' +
      '  Wrong:   { "lemma": "la maison", "pos": "NOUN", "gender": "FEMININE" }\n' +
      '  Wrong:   { "lemma": "l\'école", "pos": "NOUN", "gender": "FEMININE" }',
  },
  'es-ES': {
    articlePattern: /^(el|la)\s+(.+)$/i,
    toGender: (a) => (a.toLowerCase() === 'el' ? 'MASCULINE' : 'FEMININE'),
    promptRule:
      'Spanish nouns: lemma is ONLY the noun itself (lowercase), with NO article. ' +
      'The gender goes in "gender" as MASCULINE (el) or FEMININE (la), by the noun\'s real gender ' +
      '(agua is FEMININE even though it takes el).\n' +
      '  Correct: { "lemma": "casa", "pos": "NOUN", "gender": "FEMININE" }\n' +
      '  Wrong:   { "lemma": "la casa", "pos": "NOUN", "gender": "FEMININE" }',
  },
  // To enable a new language: append { articlePattern, toGender, promptRule } here, add its
  // articles to `shared/languages/articles.ts` and a voice to `shared/tts/adapters/google.ts`.
}

function getConvention(targetLanguageCode: string): LemmaConvention {
  return LEMMA_CONVENTIONS[targetLanguageCode] ?? NO_CONVENTION
}

// Strip any combination of leading/trailing slashes, brackets, and whitespace,
// then re-wrap in /…/. Idempotent. Returns null when the inner content is
// empty (e.g. raw was '', '[]', '//') so the column stays NULL rather than '//'.
export function normalizeIpa(raw: string | null | undefined): string | null {
  if (!raw) return null
  const inner = raw.replace(/^[/[\s]+|[/\]\s]+$/g, '')
  if (!inner) return null
  return `/${inner}/`
}

const LEMMA_MAX_LENGTH = 60

const baseFields = {
  lemma: z.string().min(1).max(LEMMA_MAX_LENGTH),
  pos: partOfSpeechSchema.nullable().optional(),
  gender: genderSchema.nullable().optional(),
  ipa: z.string().max(80).nullable().optional().catch(null),
  translation: z.string().min(1).max(200),
  sentences: z
    .array(
      z.object({
        text: z.string().min(1).max(SENTENCE_MAX_LENGTH),
        translation: z.string().min(1).max(SENTENCE_MAX_LENGTH),
      }),
    )
    .min(1)
    .max(EXAMPLES_PER_LEVEL_MAX),
}

// "die Stadt" → "Stadt" for nouns, keeping the article so the gender can be read off it.
function splitNounArticle(lemma: string, pos: string | null | undefined, conv: LemmaConvention) {
  const m = pos === 'NOUN' ? conv.articlePattern?.exec(lemma) : null
  return m ? { article: m[1]!, noun: m[2]!.trim() } : null
}

export function normalizeGeneratedLemma(
  language: string,
  raw: string,
  pos: string | null | undefined,
) {
  if (raw.length > LEMMA_MAX_LENGTH || /\p{C}/u.test(raw)) return null
  const nfc = raw.normalize('NFC').trim()
  const conv = getConvention(language)
  const split = splitNounArticle(nfc, pos, conv)
  const word = split?.noun ?? nfc
  const lemma = language === 'de-DE' && pos === 'NOUN' ? capitalizeGermanNoun(word) : word
  if (
    lemma.length === 0 ||
    lemma.length > LEMMA_MAX_LENGTH ||
    !isGeneratedLemmaForm(language, lemma, pos === 'NUMERAL')
  )
    return null
  return { lemma, articleGender: split ? (conv.toGender?.(split.article) ?? null) : undefined }
}

export function buildWordItemSchema(targetLanguageCode: string) {
  return z.object(baseFields).transform((item, ctx) => {
    const word = normalizeGeneratedLemma(targetLanguageCode, item.lemma, item.pos)
    if (!word) {
      ctx.addIssue({ code: 'custom', path: ['lemma'], message: 'Invalid lemma form' })
      return z.NEVER
    }
    return {
      ...item,
      lemma: word.lemma,
      gender: word.articleGender === undefined ? item.gender : (item.gender ?? word.articleGender),
      ipa: refineIpa(targetLanguageCode, word.lemma, normalizeIpa(item.ipa)),
    }
  })
}

export function buildWordResponseSchema(targetLanguageCode: string, nativeLanguageCode: string) {
  // Prompts ask for one variety of the language, but a model sometimes slips: such a sentence is
  // dropped, and an entry left with no sentence, or whose word is the other variety's, with it.
  // The same goes for a translation written in another variety of the native language.
  const inVariety = (text: string) => !isOffVariety(targetLanguageCode, text)
  const inNativeWriting = (text: string) => !isOffNativeWriting(nativeLanguageCode, text)
  return z.object({
    words: z
      .array(buildWordItemSchema(targetLanguageCode).nullable().catch(null))
      .transform((words) =>
        words.flatMap((word) => {
          if (!word) return []
          const sentences = word.sentences.filter(
            (s) => inVariety(s.text) && inNativeWriting(s.translation),
          )
          return inVariety(word.lemma) && inNativeWriting(word.translation) && sentences.length > 0
            ? [{ ...word, sentences }]
            : []
        }),
      ),
  })
}

export type WordItem = z.infer<ReturnType<typeof buildWordItemSchema>>

const candidateSchema = z.object({
  lemma: baseFields.lemma,
  pos: baseFields.pos,
})

export type CandidateWord = z.infer<typeof candidateSchema>

// What Gemini is held to, written with only the keywords it documents for responseJsonSchema.
// Lengths and the rest stay with the Zod schemas above; a field the parser treats as optional is
// left out of `required`, so a model with nothing to put there omits it instead of inventing one.
// `gender` must also allow null: tried on gemini-2.5-flash, a plain enum made it give every verb
// and adverb a gender, and `anyOf` with a null type did not stop that, `type: [..., 'null']` did.
const PART_OF_SPEECH_VALUES = Object.values(PartOfSpeech)
const GENDER_VALUES = Object.values(Gender)

export const CANDIDATE_WORDS_JSON_SCHEMA = {
  type: 'object',
  properties: {
    words: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          lemma: { type: 'string' },
          pos: { type: 'string', enum: PART_OF_SPEECH_VALUES },
        },
        required: ['lemma'],
      },
    },
  },
  required: ['words'],
}

export const WORD_ENTRIES_JSON_SCHEMA = {
  type: 'object',
  properties: {
    words: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          lemma: { type: 'string' },
          pos: { type: 'string', enum: PART_OF_SPEECH_VALUES },
          gender: { type: ['string', 'null'], enum: [...GENDER_VALUES, null] },
          ipa: { type: 'string' },
          translation: { type: 'string' },
          sentences: {
            type: 'array',
            minItems: 1,
            maxItems: EXAMPLES_PER_LEVEL_MAX,
            items: {
              type: 'object',
              properties: { text: { type: 'string' }, translation: { type: 'string' } },
              required: ['text', 'translation'],
            },
          },
        },
        required: ['lemma', 'translation', 'sentences'],
      },
    },
  },
  required: ['words'],
}

export function buildCandidateResponseSchema(targetLanguageCode: string) {
  const entry = candidateSchema
    .transform((word, ctx) => {
      const normalized = normalizeGeneratedLemma(targetLanguageCode, word.lemma, word.pos)
      if (!normalized) {
        ctx.addIssue({ code: 'custom', path: ['lemma'], message: 'Invalid lemma form' })
        return z.NEVER
      }
      return { ...word, lemma: normalized.lemma }
    })
    .refine((word) => !isOffVariety(targetLanguageCode, word.lemma))
    .nullable()
    .catch(null)
  return z.object({
    words: z.array(entry).transform((words) => words.filter((w) => w !== null)),
  })
}

// A word with its two example sentences and their translations is about 130-180 Claude tokens
// (more for CJK and IPA), so this leaves headroom. Only tokens actually written are billed.
const TOKENS_PER_WORD = 250
const MIN_OUTPUT_TOKENS = 2048
// Output speed is about 60 tokens/s on the slowest provider, so each word asked for adds time.
const SECONDS_PER_WORD = 2

/** Room a request for `count` words needs: the cap on its reply and how long one try may take. */
export function dailyWordsBudget(count: number) {
  return {
    maxTokens: Math.max(MIN_OUTPUT_TOKENS, 512 + count * TOKENS_PER_WORD),
    timeoutMs: LLM_REQUEST_TIMEOUT_MS + count * SECONDS_PER_WORD * 1000,
  }
}

interface PromptContext {
  targetLanguageCode: string
  targetLanguageName: string
  nativeLanguageName: string
  cefr: string
}

const POS_CHOICES = partOfSpeechSchema.options.join('|')

function systemPrompt(params: PromptContext) {
  const target = targetLanguageForPrompt(params.targetLanguageCode, params.targetLanguageName)
  return `You are a vocabulary curator for a language learner.
Target language: ${target.name}. Native language (for translations): ${params.nativeLanguageName}.
CEFR level: ${params.cefr}. Select words suited to this level — common, useful, level-appropriate.${target.varietyLine}`
}

/** First request: just the words, cheap enough to ask for many and drop those the user has. */
export function buildCandidateWordsPrompt(
  params: PromptContext & { count: number; excludeLemmas: string[] },
) {
  const target = targetLanguageForPrompt(params.targetLanguageCode, params.targetLanguageName)
  const exclude = params.excludeLemmas
  const germanRule =
    params.targetLanguageCode === 'de-DE'
      ? '\n- German nouns must be capitalized, without articles. Preserve valid special letters and compounds. Use the correct part of speech.'
      : ''
  const genderFormRule = hasGenderForms(params.targetLanguageCode)
    ? '\n- Adjectives and interjections: only the masculine form (e.g. "obrigado", never "obrigada")'
    : ''

  const user = `List exactly ${params.count} ${target.name} lemmas suitable for CEFR ${params.cefr}.
Prefer the target level. Only use vocabulary one CEFR level below when appropriate; for A1 use A1 only. Aim for varied topics and uses suited to the target level.
For a familiar lemma, its advanced sense or collocation must be appropriate to this level.

Return a JSON object with shape:
{ "words": [ { "lemma": "string (dictionary form)", "pos": "${POS_CHOICES}" } ] }

Rules:
- Lemma is the dictionary form; do not prefix with articles or particles
- Do not list articles (words like "the" and "a")${genderFormRule}
- Lowercase unless orthography requires otherwise${germanRule}
- Avoid these lemmas: ${exclude.length ? exclude.join(', ') : '(none)'}
- Return ONLY the JSON object, no prose, no code fences.`

  return { system: systemPrompt(params), user }
}

/** Second request: the full entries for the words that were picked. */
export function buildDailyWordsPrompt(
  params: PromptContext & { nativeLanguageCode: string; words: CandidateWord[] },
) {
  const target = targetLanguageForPrompt(params.targetLanguageCode, params.targetLanguageName)
  const conv = getConvention(params.targetLanguageCode)
  const articleRule = conv.promptRule
    ? `- ${conv.promptRule}`
    : '- Lemma is the dictionary form; do not prefix with articles or particles.'
  const wordList = params.words
    .map((w) => (w.pos ? `- ${w.lemma} (${w.pos})` : `- ${w.lemma}`))
    .join('\n')

  const user = `Write vocabulary entries for exactly these ${target.name} lemmas, keeping their order and matching each listed lemma and part of speech:
${wordList}

Return a JSON object with shape:
{
  "words": [
    {
      "lemma": "string (dictionary form, NO article — see rules)",
      "pos": "${POS_CHOICES}",
      "gender": "MASCULINE|FEMININE|NEUTER|null (see rules — required for nouns in gendered languages, null otherwise)",
      "ipa": "string in /.../ form (phonemic), or null",
      "translation": "translation into ${params.nativeLanguageName}",
      "sentences": [
        { "text": "example sentence in ${target.name}", "translation": "in ${params.nativeLanguageName}" }
      ]
    }
  ]
}

Rules:
- Give exactly ${EXAMPLES_PER_LEVEL_TARGET} example sentences per word, each under 20 words. ${progressiveExamples(params.cefr)}
- Use a sense suited to the target level or one level below (A1 stays A1). An advanced sense or collocation must be evident in its use.
- ${faithfulTranslationRule(params.nativeLanguageCode)}
- IPA: phonemic notation wrapped in /.../, e.g. /ʃtat/, /fɛɐ̯ˈɡaŋənhaɪ̯t/. Use the target variety and the intended sense; return null if uncertain. Never use [...] (phonetic).
${articleRule}
- Non-noun lemmas: lowercase unless orthography requires otherwise
- Return ONLY the JSON object, no prose, no code fences.`

  return { system: systemPrompt(params), user }
}
