-- Portuguese audio is now spoken by a voice from Portugal (pt-PT, was pt-BR). Clients play a
-- stored audioUrl directly, so those are cleared; each is synthesised again on its next play,
-- under a new key (a replaced file would stay cached for a year under the old one).
--
-- The old mp3 objects on R2 can be cleaned up afterwards with:
--   pnpm --filter ./server audit:audio --delete --confirm
--
-- Idempotent: rows whose audioUrl is already NULL are skipped.

UPDATE "VocabularyCard"
SET "audioUrl" = NULL
WHERE "languageCode" = 'pt'
  AND "audioUrl" IS NOT NULL;

UPDATE "ExampleSentence" e
SET "audioUrl" = NULL
FROM "VocabularyCard" c
WHERE e."cardId" = c.id
  AND c."languageCode" = 'pt'
  AND e."audioUrl" IS NOT NULL;
