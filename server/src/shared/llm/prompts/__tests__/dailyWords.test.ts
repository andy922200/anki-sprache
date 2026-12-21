import { describe, expect, it } from 'vitest'
import { Gender, PartOfSpeech } from '@/generated/prisma/enums.js'
import { LLM_REQUEST_TIMEOUT_MS } from '../../limits.js'
import {
  CANDIDATE_WORDS_JSON_SCHEMA,
  WORD_ENTRIES_JSON_SCHEMA,
  buildCandidateResponseSchema,
  buildCandidateWordsPrompt,
  buildDailyWordsPrompt,
  buildWordItemSchema,
  buildWordResponseSchema,
  dailyWordsBudget,
  normalizeIpa,
} from '../dailyWords.js'

const baseSentences = [{ text: 'Foo bar baz.', translation: 'foo bar baz.' }]

describe('buildWordItemSchema', () => {
  it('strips German noun article and backfills gender from prefix', () => {
    const out = buildWordItemSchema('de-DE').parse({
      lemma: 'die Stadt',
      pos: 'NOUN',
      translation: 'city',
      sentences: baseSentences,
    })
    expect(out.lemma).toBe('Stadt')
    expect(out.gender).toBe('FEMININE')
  })

  it.each([
    ['der Zug', 'Zug', 'MASCULINE'],
    ['die Stadt', 'Stadt', 'FEMININE'],
    ['das Kind', 'Kind', 'NEUTER'],
  ] as const)(
    'strips the German article from %j to %s and maps it to %s',
    (lemma, stripped, gender) => {
      const out = buildWordItemSchema('de-DE').parse({
        lemma,
        pos: 'NOUN',
        translation: 'x',
        sentences: baseSentences,
      })
      expect(out.lemma).toBe(stripped)
      expect(out.gender).toBe(gender)
    },
  )

  it('rejects the old German article values as a gender', () => {
    const result = buildWordItemSchema('de-DE').safeParse({
      lemma: 'Stadt',
      pos: 'NOUN',
      gender: 'DIE',
      translation: 'city',
      sentences: baseSentences,
    })
    expect(result.success).toBe(false)
  })

  it('keeps explicit gender when LLM already provided one', () => {
    const out = buildWordItemSchema('de-DE').parse({
      lemma: 'der Zug',
      pos: 'NOUN',
      gender: 'MASCULINE',
      translation: 'train',
      sentences: baseSentences,
    })
    expect(out.lemma).toBe('Zug')
    expect(out.gender).toBe('MASCULINE')
  })

  it('strips Portuguese noun article and maps o/a to MASCULINE/FEMININE', () => {
    const fem = buildWordItemSchema('pt-PT').parse({
      lemma: 'a palavra',
      pos: 'NOUN',
      translation: 'word',
      sentences: baseSentences,
    })
    expect(fem.lemma).toBe('palavra')
    expect(fem.gender).toBe('FEMININE')

    const masc = buildWordItemSchema('pt-PT').parse({
      lemma: 'o livro',
      pos: 'NOUN',
      translation: 'book',
      sentences: baseSentences,
    })
    expect(masc.lemma).toBe('livro')
    expect(masc.gender).toBe('MASCULINE')
  })

  it('keeps an explicit Portuguese gender when the LLM already provided one', () => {
    const out = buildWordItemSchema('pt-PT').parse({
      lemma: 'problema',
      pos: 'NOUN',
      gender: 'MASCULINE',
      translation: 'problem',
      sentences: baseSentences,
    })
    expect(out.lemma).toBe('problema')
    expect(out.gender).toBe('MASCULINE')
  })

  it('does not touch non-noun lemmas even in German', () => {
    const out = buildWordItemSchema('de-DE').parse({
      lemma: 'fahren',
      pos: 'VERB',
      translation: 'to drive',
      sentences: baseSentences,
    })
    expect(out.lemma).toBe('fahren')
    expect(out.gender).toBeUndefined()
  })

  it('leaves lemma untouched for languages without an article convention', () => {
    const out = buildWordItemSchema('en-US').parse({
      lemma: 'die Stadt',
      pos: 'NOUN',
      translation: 'city',
      sentences: baseSentences,
    })
    expect(out.lemma).toBe('die Stadt')
  })

  it('falls back to no-op for languages with no convention', () => {
    const out = buildWordItemSchema('ja-JP').parse({
      lemma: 'USBメモリー',
      pos: 'NOUN',
      translation: 'cat',
      sentences: baseSentences,
    })
    expect(out.lemma).toBe('USBメモリー')
  })

  it.each([
    ['fr-FR', 'le livre', 'livre', 'MASCULINE'],
    ['fr-FR', 'la maison', 'maison', 'FEMININE'],
    ['fr-FR', 'La Maison', 'Maison', 'FEMININE'],
    ['es-ES', 'el libro', 'libro', 'MASCULINE'],
    ['es-ES', 'la casa', 'casa', 'FEMININE'],
  ] as const)(
    'strips the %s article from %j and maps it to a gender',
    (lang, lemma, stripped, gender) => {
      const out = buildWordItemSchema(lang).parse({
        lemma,
        pos: 'NOUN',
        translation: 'x',
        sentences: baseSentences,
      })
      expect(out.lemma).toBe(stripped)
      expect(out.gender).toBe(gender)
    },
  )

  it('strips the elided French article but leaves the gender to the LLM', () => {
    const withGender = buildWordItemSchema('fr-FR').parse({
      lemma: "l'école",
      pos: 'NOUN',
      gender: 'FEMININE',
      translation: 'school',
      sentences: baseSentences,
    })
    expect(withGender.lemma).toBe('école')
    expect(withGender.gender).toBe('FEMININE')

    const without = buildWordItemSchema('fr-FR').parse({
      lemma: 'l\u2019arbre',
      pos: 'NOUN',
      translation: 'tree',
      sentences: baseSentences,
    })
    expect(without.lemma).toBe('arbre')
    expect(without.gender ?? null).toBeNull()
  })

  it.each([
    ['fr-FR', 'lame'],
    ['fr-FR', 'lecteur'],
    ['es-ES', 'ella'],
    ['es-ES', 'elefante'],
  ])('does not mistake the start of %s %j for an article', (lang, lemma) => {
    const out = buildWordItemSchema(lang).parse({
      lemma,
      pos: 'NOUN',
      translation: 'x',
      sentences: baseSentences,
    })
    expect(out.lemma).toBe(lemma)
  })

  it('keeps an explicit French gender over the article prefix', () => {
    const out = buildWordItemSchema('fr-FR').parse({
      lemma: 'le mer',
      pos: 'NOUN',
      gender: 'FEMININE',
      translation: 'sea',
      sentences: baseSentences,
    })
    expect(out.gender).toBe('FEMININE')
  })

  it('normalizes IPA via the schema transform regardless of pos/language', () => {
    const out = buildWordItemSchema('en-US').parse({
      lemma: 'cat',
      pos: 'NOUN',
      ipa: '[kæt]',
      translation: 'cat',
      sentences: baseSentences,
    })
    expect(out.ipa).toBe('/kæt/')
  })

  it('writes a Portuguese IPA in the deck notation and drops one that cannot be the word', () => {
    const parse = (lemma: string, ipa: string) =>
      buildWordItemSchema('pt-PT').parse({
        lemma,
        pos: 'NOUN',
        ipa,
        translation: 'x',
        sentences: baseSentences,
      })
    expect(parse('frigorífico', '[fɾiɣuˈɾifiku]').ipa).toBe('/fɾiɡuˈɾifiku/')
    expect(parse('comboio', '/kõˈbojlu/').ipa).toBeNull()
    // the rest of the entry is kept
    expect(parse('comboio', '/kõˈbojlu/').lemma).toBe('comboio')
  })
})

describe('normalizeIpa', () => {
  it.each([
    ['ʃtat', '/ʃtat/'],
    ['/ʃtat/', '/ʃtat/'],
    ['[fɛɐ̯ˈɡaŋənhaɪ̯t]', '/fɛɐ̯ˈɡaŋənhaɪ̯t/'],
    ['  /kæt/  ', '/kæt/'],
    ['/kæt]', '/kæt/'],
  ])('wraps %j as %j', (input, expected) => {
    expect(normalizeIpa(input)).toBe(expected)
  })

  it.each([null, undefined, '', '[]', '//', '   '])('returns null for %j', (input) => {
    expect(normalizeIpa(input)).toBeNull()
  })
})

describe('buildDailyWordsPrompt', () => {
  const prompt = (code: string) =>
    buildDailyWordsPrompt({
      targetLanguageCode: code,
      targetLanguageName: code,
      nativeLanguageName: 'English',
      nativeLanguageCode: 'en-US',
      cefr: 'A1',
      words: [{ lemma: 'x', pos: 'NOUN' }],
    }).user

  it.each([
    ['fr-FR', 'French nouns: lemma is ONLY the noun itself'],
    ['es-ES', 'Spanish nouns: lemma is ONLY the noun itself'],
  ])('gives %s its own noun rule', (code, rule) => {
    expect(prompt(code)).toContain(rule)
    expect(prompt(code)).not.toContain('do not prefix with articles or particles')
  })

  it('tells the model to use the same gender values for German as for every other language', () => {
    expect(prompt('de-DE')).toContain('MASCULINE (der), FEMININE (die) or NEUTER (das)')
  })

  it.each(['de-DE', 'pt-PT', 'fr-FR', 'es-ES', 'ja-JP'])(
    'no longer offers DER/DIE/DAS as a %s gender',
    (code) => {
      expect(prompt(code)).not.toContain('DER')
      expect(prompt(code)).not.toContain('DIE')
      expect(prompt(code)).not.toContain('DAS')
      expect(prompt(code)).toContain('"gender": "MASCULINE|FEMININE|NEUTER|null')
    },
  )

  it('keeps the generic rule for a language without a convention', () => {
    expect(prompt('ja-JP')).toContain('do not prefix with articles or particles')
  })
})

describe('the two requests', () => {
  const context = {
    targetLanguageName: 'Portuguese',
    nativeLanguageName: 'English',
    nativeLanguageCode: 'en-US',
    cefr: 'A1',
  }

  it('asks for candidates by number, naming what to avoid and no example sentences', () => {
    const { user } = buildCandidateWordsPrompt({
      ...context,
      targetLanguageCode: 'pt-PT',
      count: 30,
      excludeLemmas: ['gato', 'livro'],
    })

    expect(user).toContain('List exactly 30 European Portuguese lemmas')
    expect(user).toContain('Avoid these lemmas: gato, livro\n')
    expect(user).not.toContain('sentences')
  })

  it('asks for no articles, and one gender form where words have two', () => {
    const ask = (targetLanguageCode: string) =>
      buildCandidateWordsPrompt({ ...context, targetLanguageCode, count: 30, excludeLemmas: [] })
        .user

    expect(ask('pt-PT')).toContain('- Do not list articles')
    expect(ask('pt-PT')).toContain('never "obrigada"')
    expect(ask('de-DE')).toContain('- Do not list articles')
    expect(ask('de-DE')).toContain('German nouns must be capitalized, without articles')
    expect(ask('de-DE')).not.toContain('obrigada')
  })

  it('asks for the Portuguese of Portugal in both requests', () => {
    const portuguese = { ...context, targetLanguageCode: 'pt-PT' }
    const prompts = [
      buildCandidateWordsPrompt({ ...portuguese, count: 30, excludeLemmas: [] }),
      buildDailyWordsPrompt({ ...portuguese, words: [{ lemma: 'casa', pos: 'NOUN' }] }),
    ]

    for (const { system, user } of prompts) {
      expect(system).toContain('Target language: European Portuguese.')
      expect(system).toContain('never "ônibus"')
      expect(user).toContain('European Portuguese')
    }
    const german = buildCandidateWordsPrompt({
      ...context,
      targetLanguageName: 'German',
      targetLanguageCode: 'de-DE',
      count: 30,
      excludeLemmas: [],
    })
    expect(german.system).toContain('Target language: German.')
    expect(german.system).not.toContain('ônibus')
  })

  it('names the picked words when asking for their entries', () => {
    const { user } = buildDailyWordsPrompt({
      ...context,
      targetLanguageCode: 'pt-PT',
      words: [{ lemma: 'casa', pos: 'NOUN' }, { lemma: 'oi' }],
    })

    expect(user).toContain('- casa (NOUN)\n- oi\n')
  })

  it('keeps the lexical and example difficulty policies distinct', () => {
    const input = {
      ...context,
      nativeLanguageName: 'Chinese (Traditional)',
      nativeLanguageCode: 'zh-TW',
      targetLanguageCode: 'pt-PT',
      cefr: 'B2',
    }
    expect(buildCandidateWordsPrompt({ ...input, count: 90, excludeLemmas: [] }).user).toContain(
      'Only use vocabulary one CEFR level below when appropriate; for A1 use A1 only.',
    )
    const { user } = buildDailyWordsPrompt({ ...input, words: [{ lemma: 'casa', pos: 'NOUN' }] })
    expect(user).toContain('Example 1: simple, natural, and clearly shows the intended sense')
    expect(user).toContain('appropriate to target CEFR B2')
    expect(user).toContain('Preserve who does what to whom')
    expect(user).toContain('natural Taiwanese Traditional Chinese')
    expect(user).toContain('return null if uncertain')
  })
})

describe('buildCandidateResponseSchema', () => {
  const parse = (code: string, words: unknown[]) =>
    buildCandidateResponseSchema(code).parse({ words }).words

  it('strips noun articles, so a candidate is compared with the stored lemma', () => {
    expect(parse('pt-PT', [{ lemma: 'o gato', pos: 'NOUN' }])).toEqual([
      { lemma: 'gato', pos: 'NOUN' },
    ])
  })

  it('drops an unusable entry and keeps the rest', () => {
    const words = parse('pt-PT', [
      { lemma: 'este', pos: 'DETERMINER' },
      { lemma: '', pos: 'NOUN' },
      'casa',
      { lemma: 'mar', pos: 'NOUN' },
    ])

    expect(words).toEqual([{ lemma: 'mar', pos: 'NOUN' }])
  })

  it('drops a Brazilian word, since the deck teaches the Portuguese of Portugal', () => {
    const words = parse('pt-PT', [
      { lemma: 'ônibus', pos: 'NOUN' },
      { lemma: 'autocarro', pos: 'NOUN' },
      { lemma: 'banheiro', pos: 'NOUN' },
    ])

    expect(words).toEqual([{ lemma: 'autocarro', pos: 'NOUN' }])
  })

  it('does not apply the Portuguese rule to another language', () => {
    expect(parse('de-DE', [{ lemma: 'ônibus', pos: 'NOUN' }])).toHaveLength(1)
  })
})

describe('buildWordResponseSchema', () => {
  const entry = (lemma: string, sentences: string[], translation = 'x') => ({
    lemma,
    pos: 'NOUN',
    translation,
    sentences: sentences.map((text) => ({ text, translation: 'y' })),
  })
  const parse = (code: string, words: unknown[], native = 'en-US') =>
    buildWordResponseSchema(code, native).parse({ words }).words

  describe('with Chinese translations', () => {
    const sentence = (text: string, translation: string) => ({ text, translation })
    const withTranslations = (translation: string, sentences: ReturnType<typeof sentence>[]) => ({
      lemma: 'amarelo',
      pos: 'ADJECTIVE',
      translation,
      sentences,
    })

    it('drops a sentence translated into Cantonese and keeps the entry', () => {
      const words = parse(
        'pt-PT',
        [
          withTranslations('黃色', [
            sentence('O sol é amarelo.', '太陽係黃色嘅。'),
            sentence('Eu tenho um carro amarelo.', '我有一輛黃色的車。'),
          ]),
        ],
        'zh-TW',
      )
      expect(words).toHaveLength(1)
      expect(words[0]!.sentences.map((s) => s.text)).toEqual(['Eu tenho um carro amarelo.'])
    })

    it('drops an entry with no sentence left, or whose own translation is Cantonese', () => {
      expect(
        parse(
          'pt-PT',
          [withTranslations('黃色', [sentence('Onde moras?', '你住喺邊度？')])],
          'zh-TW',
        ),
      ).toEqual([])
      expect(
        parse(
          'pt-PT',
          [withTranslations('黃色嘅', [sentence('Onde moras?', '你住在哪裡？')])],
          'zh-TW',
        ),
      ).toEqual([])
    })

    it('does not touch the translations of a reader of another language', () => {
      expect(
        parse('pt-PT', [withTranslations('x', [sentence('Onde moras?', '你住喺邊度？')])], 'en-US'),
      ).toHaveLength(1)
    })
  })

  it('drops an entry whose word is Brazilian', () => {
    const words = parse('pt-PT', [
      entry('ônibus', ['O autocarro chega.']),
      entry('autocarro', ['O autocarro chega.']),
    ])

    expect(words.map((w) => w.lemma)).toEqual(['autocarro'])
  })

  it('drops a Brazilian sentence and keeps the entry with the others', () => {
    const [word] = parse('pt-PT', [
      entry('esperar', ['Eu espero o ônibus aqui.', 'Eu espero o autocarro aqui.']),
    ])

    expect(word?.sentences.map((s) => s.text)).toEqual(['Eu espero o autocarro aqui.'])
  })

  it('drops an entry whose every sentence is Brazilian, so it is never saved with them', () => {
    const words = parse('pt-PT', [
      entry('comer', ['Eu estou comendo pão.', 'Ela está comendo agora.']),
      entry('beber', ['Eu bebo água.']),
    ])

    expect(words.map((w) => w.lemma)).toEqual(['beber'])
  })

  it('does not apply the Portuguese rule to another language', () => {
    expect(parse('de-DE', [entry('Zug', ['Der Zug ist ein trem.'])])).toHaveLength(1)
  })
})

describe('dailyWordsBudget', () => {
  it('never goes below the default reply size, even for one word', () => {
    expect(dailyWordsBudget(1).maxTokens).toBe(2048)
  })

  it('gives each extra word its own room, in tokens and in time', () => {
    const five = dailyWordsBudget(5)
    const thirty = dailyWordsBudget(30)

    expect(thirty.maxTokens).toBeGreaterThan(five.maxTokens)
    expect(thirty.timeoutMs - five.timeoutMs).toBe(25 * 2000)
  })

  it('stays within what one non-streaming request may ask for', () => {
    // The Anthropic SDK refuses a non-streaming request above about 21,000 output tokens.
    expect(dailyWordsBudget(30).maxTokens).toBeLessThan(21_000)
  })

  it('never allows less time per try than the default', () => {
    expect(dailyWordsBudget(1).timeoutMs).toBeGreaterThanOrEqual(LLM_REQUEST_TIMEOUT_MS)
  })
})

describe('the JSON schemas given to a provider that can enforce one', () => {
  const entry = WORD_ENTRIES_JSON_SCHEMA.properties.words.items
  const candidate = CANDIDATE_WORDS_JSON_SCHEMA.properties.words.items

  it('lists the parts of speech and genders the database knows, so none is refused', () => {
    expect(entry.properties.pos.enum).toEqual(Object.values(PartOfSpeech))
    expect(entry.properties.gender.enum).toEqual([...Object.values(Gender), null])
    expect(candidate.properties.pos.enum).toEqual(Object.values(PartOfSpeech))
  })

  it('lets a word without a gender say so, or the model gives verbs and adverbs one', () => {
    expect(entry.properties.gender.type).toEqual(['string', 'null'])
  })

  it('requires only what the entry parser needs, and a reply of just that is accepted', () => {
    expect([...entry.required].sort()).toEqual(['lemma', 'sentences', 'translation'])
    const reply = {
      words: [
        {
          lemma: 'casa',
          translation: 'house',
          sentences: [{ text: 'A casa é grande.', translation: 'The house is big.' }],
        },
      ],
    }
    expect(buildWordResponseSchema('pt-PT', 'en-US').parse(reply).words).toHaveLength(1)
  })

  it('requires only a lemma per candidate, and a reply of just that is accepted', () => {
    expect(candidate.required).toEqual(['lemma'])
    expect(
      buildCandidateResponseSchema('pt-PT').parse({ words: [{ lemma: 'casa' }] }).words,
    ).toEqual([{ lemma: 'casa' }])
  })

  it('uses only the keywords Gemini documents for responseJsonSchema', () => {
    const supported = ['type', 'properties', 'required', 'items', 'enum', 'minItems', 'maxItems']
    const keywordsOf = (node: object): string[] =>
      Object.entries(node).flatMap(([keyword, value]) => {
        if (keyword === 'properties') {
          return [keyword, ...Object.values(value as object).flatMap(keywordsOf)]
        }
        return keyword === 'items' ? [keyword, ...keywordsOf(value as object)] : [keyword]
      })

    for (const schema of [CANDIDATE_WORDS_JSON_SCHEMA, WORD_ENTRIES_JSON_SCHEMA]) {
      expect(keywordsOf(schema).filter((keyword) => !supported.includes(keyword))).toEqual([])
    }
  })
})

describe('generated lemma and IPA validation', () => {
  it.each([
    ['wohnung', 'NOUN', 'Wohnung'],
    ['die wohnung', 'NOUN', 'Wohnung'],
    ['Familie', 'NOUN', 'Familie'],
    ['umwelt', 'NOUN', 'Umwelt'],
    ['essen', 'NOUN', 'Essen'],
    ['essen', 'VERB', 'essen'],
    ['essen', null, 'essen'],
    ['o\u0308l', 'NOUN', 'Öl'],
    ['eBay', 'NOUN', 'eBay'],
    ['E-Mail-Adresse', 'NOUN', 'E-Mail-Adresse'],
    ['die Deutsche Bahn', 'NOUN', 'Deutsche Bahn'],
  ] as const)('normalizes German %s (%s) identically in both stages', (lemma, pos, expected) => {
    const candidate = buildCandidateResponseSchema('de-DE').parse({ words: [{ lemma, pos }] })
    const entry = buildWordItemSchema('de-DE').parse({
      lemma,
      pos,
      translation: '詞義',
      sentences: baseSentences,
    })
    expect(candidate.words).toEqual([{ lemma: expected, pos }])
    expect(entry).toMatchObject({ lemma: expected, pos })
  })

  it.each([
    ['pt-PT', 'cafe\u0301', 'café'],
    ['fr-FR', 'aujourd’hui', 'aujourd’hui'],
    ['de-DE', 'Fußgänger', 'Fußgänger'],
    ['en-US', 'U.S.', 'U.S.'],
    ['es-ES', 'año', 'año'],
    ['ja-JP', 'USBメモリー', 'USBメモリー'],
    ['ja-JP', '取り戻す', '取り戻す'],
    ['ja-JP', '時々', '時々'],
  ])('keeps valid %s lemma %s', (language, lemma, expected) => {
    expect(buildCandidateResponseSchema(language).parse({ words: [{ lemma }] }).words).toEqual([
      { lemma: expected },
    ])
  })

  it.each([
    ['pt-PT', 'praz\u043e', 'prazo'],
    ['de-DE', 'H\u0430us', 'Haus'],
    ['ja-JP', 'カ\u0430ド', 'カード'],
    ['en-US', 'ca\u0000t', 'cat'],
  ])('drops only the illegal lemma in a %s envelope', (language, illegal, valid) => {
    const entry = { translation: '詞義', sentences: baseSentences }
    expect(
      buildCandidateResponseSchema(language).parse({
        words: [{ lemma: illegal }, { lemma: valid }],
      }).words,
    ).toEqual([{ lemma: valid }])
    expect(
      buildWordResponseSchema(language, 'zh-TW')
        .parse({
          words: [
            { ...entry, lemma: illegal },
            { ...entry, lemma: valid },
          ],
        })
        .words.map(({ lemma }) => lemma),
    ).toEqual([valid])
  })

  it.each(['/fɾiɡuˈɾიფiku/', '/kæt😀/', '/ˈː/', '/k/æt/', '/kæt\nmo/', 123, 'a'.repeat(81)])(
    'clears illegal IPA %j without losing the entry',
    (ipa) => {
      expect(
        buildWordItemSchema('en-US').parse({
          lemma: 'cat',
          translation: '貓',
          sentences: baseSentences,
          ipa,
        }),
      ).toMatchObject({ lemma: 'cat', translation: '貓', sentences: baseSentences, ipa: null })
    },
  )

  it.each(['/ˌa.t͡ʃiˈn̩ː/', '/fɛɐ̯ˈɡaŋənhaɪ̯t/', '/tʲoː/', '/kõˈboju/'])(
    'preserves valid IPA %s',
    (ipa) => {
      expect(
        buildWordItemSchema('en-US').parse({
          lemma: 'cat',
          translation: '貓',
          sentences: baseSentences,
          ipa,
        }).ipa,
      ).toBe(ipa)
    },
  )
})
