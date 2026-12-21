INSERT INTO "Language" (code, name, "nativeName") VALUES
  ('de-DE', 'German', 'Deutsch'), ('en-US', 'English', 'English'), ('ja-JP', 'Japanese', '日本語'),
  ('pt-PT', 'Portuguese', 'Português'), ('zh-TW', 'Chinese', '繁體中文'),
  ('fr-FR', 'French', 'Français'), ('es-ES', 'Spanish', 'Español')
ON CONFLICT (code) DO NOTHING;

INSERT INTO "User" (id, email, "displayName", timezone, "updatedAt", "deletedAt") VALUES
  ('user', 'phase3@example.test', 'Phase 3', 'Asia/Taipei', '2026-12-18', NULL),
  ('deleted', 'deleted@example.test', 'Deleted', 'UTC', '2026-12-18', '2026-12-18');

INSERT INTO "OAuthAccount" (id, "userId", provider, "providerAccountId")
VALUES ('oauth', 'user', 'GOOGLE', 'phase3-subject');

INSERT INTO "RefreshToken" (id, "userId", "tokenHash", "expiresAt", "revokedAt")
VALUES ('refresh', 'user', 'change-me-hash', '2040-01-01', '2026-12-18');

INSERT INTO "UserSettings" ("userId", "targetLanguageCode", "nativeLanguageCode", "cefrLevel",
  "dailyNewCount", "maxDueCards", "preferredLlmProvider", "preferredLlmModel", theme, "updatedAt")
VALUES ('user', 'de-DE', 'zh-TW', 'B1', 7, 45, 'OPENAI', 'change-me-model', 'DARK', '2026-12-18');

INSERT INTO "LlmApiKey" (id, "userId", provider, "encryptedKey", iv, "authTag", "keyFingerprint", "updatedAt")
VALUES ('key1', 'user', 'OPENAI', decode('abcd', 'hex'), decode('cafe', 'hex'), decode('ffff', 'hex'), 'synthetic1', '2026-12-18'),
       ('key2', 'deleted', 'GOOGLE', decode('abcd', 'hex'), decode('cafe', 'hex'), decode('ffff', 'hex'), 'synthetic2', '2026-12-18');

INSERT INTO "VocabularyCard" (id, "languageCode", lemma, "surfaceForm", "partOfSpeech", gender, ipa,
  "cefrLevel", "sourceProvider", "audioUrl", "updatedAt")
VALUES ('word', 'de-DE', 'Stadt', 'Stadt', 'NOUN', 'FEMININE', 'ʃtat', 'B1', 'ANTHROPIC', 'http://127.0.0.1/card.mp3', '2026-12-18'),
       ('no-pos', 'de-DE', 'hallo', NULL, NULL, NULL, NULL, 'A1', NULL, NULL, '2026-12-18');

INSERT INTO "CardTranslation" (id, "cardId", "nativeLanguageCode", translation)
VALUES ('ct-tw', 'word', 'zh-TW', '城市'), ('ct-en', 'word', 'en-US', 'city');

INSERT INTO "ExampleSentence" (id, "cardId", "cefrLevel", text, "audioUrl", "orderIndex")
VALUES ('ex', 'word', 'B1', 'Wir wohnen in der Stadt.', 'http://127.0.0.1/example.mp3', 2);

INSERT INTO "ExampleSentenceTranslation" (id, "exampleId", "nativeLanguageCode", translation)
VALUES ('et-tw', 'ex', 'zh-TW', '我們住在城裡。'), ('et-en', 'ex', 'en-US', 'We live in the city.');

INSERT INTO "UserCardState" (id, "userId", "cardId", due, stability, difficulty, "scheduledDays",
  "learningSteps", reps, lapses, state, "lastReview", "updatedAt")
VALUES ('state', 'user', 'word', '2027-01-01', 12.345, 8.17, 14, 2, 4, 1, 'REVIEW', '2026-12-18', '2026-12-18');

INSERT INTO "ReviewLog" (id, "userId", "cardId", "userCardStateId", rating, mode, "durationMs",
  "stabilityBefore", "stabilityAfter", "difficultyBefore", "difficultyAfter", "stateBefore", "stateAfter")
VALUES ('review', 'user', 'word', 'state', 'GOOD', 'FLIP', 400, 6.11, 12.345, 7.8, 8.17, 'RELEARNING', 'REVIEW');

INSERT INTO "DailyGenerationLog" (id, "userId", "generationDate", "languageCode", "cefrLevel", "cardIds", provider)
VALUES ('deck', 'user', '2026-12-18', 'de-DE', 'B1', ARRAY['word','no-pos'], 'GOOGLE');

INSERT INTO "LlmUsageLog" (id, "userId", provider, model, purpose, "promptTokens", "completionTokens", "latencyMs", success, "errorCode")
VALUES ('usage1', 'user', 'OPENAI', 'synthetic-byok-model', 'DAILY_GEN', 17, 23, 51, true, NULL),
       ('usage2', 'user', 'GOOGLE', 'synthetic-managed-model', 'EXAMPLE_REGEN', 11, 3, 31, false, 'LLM_INVALID_RESPONSE');
