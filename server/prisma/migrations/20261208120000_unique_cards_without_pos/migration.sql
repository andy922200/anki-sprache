-- A word without a part of speech was not covered by the unique key (Postgres treats NULLs as
-- distinct), so concurrent jobs could each create their own card for it.
--
-- Existing duplicates are first merged into the oldest card, then the index is rebuilt with
-- NULLS NOT DISTINCT. Prisma's schema cannot express that option, so it lives only here.

BEGIN;

LOCK TABLE "VocabularyCard" IN SHARE ROW EXCLUSIVE MODE;

-- Each duplicate and the card it is merged into.
CREATE TEMP TABLE "_card_merge" ON COMMIT DROP AS
SELECT id AS "dupId", "keeperId"
FROM (
  SELECT id, first_value(id) OVER (
    PARTITION BY "languageCode", lemma ORDER BY "createdAt", id
  ) AS "keeperId"
  FROM "VocabularyCard"
  WHERE "partOfSpeech" IS NULL
) c
WHERE id <> "keeperId";

-- Translations for a native language the kept card lacks move over (one per language).
UPDATE "CardTranslation" t
SET "cardId" = pick."keeperId"
FROM (
  SELECT DISTINCT ON (m."keeperId", ct."nativeLanguageCode") ct.id, m."keeperId"
  FROM "CardTranslation" ct
  JOIN "_card_merge" m ON m."dupId" = ct."cardId"
  WHERE NOT EXISTS (
    SELECT 1 FROM "CardTranslation" k
    WHERE k."cardId" = m."keeperId" AND k."nativeLanguageCode" = ct."nativeLanguageCode"
  )
  ORDER BY m."keeperId", ct."nativeLanguageCode", ct."createdAt", ct.id
) pick
WHERE t.id = pick.id;

-- For a CEFR level the kept card has no examples at, one duplicate's set moves over.
UPDATE "ExampleSentence" e
SET "cardId" = donor."keeperId"
FROM (
  SELECT DISTINCT ON (m."keeperId", ex."cefrLevel") m."keeperId", m."dupId", ex."cefrLevel"
  FROM "ExampleSentence" ex
  JOIN "_card_merge" m ON m."dupId" = ex."cardId"
  WHERE NOT EXISTS (
    SELECT 1 FROM "ExampleSentence" k
    WHERE k."cardId" = m."keeperId" AND k."cefrLevel" = ex."cefrLevel"
  )
  ORDER BY m."keeperId", ex."cefrLevel", m."dupId"
) donor
WHERE e."cardId" = donor."dupId" AND e."cefrLevel" = donor."cefrLevel";

-- A user keeps one study state per word: the most reviewed one.
CREATE TEMP TABLE "_state_merge" ON COMMIT DROP AS
SELECT s.id AS "stateId", g."keeperId", first_value(s.id) OVER (
  PARTITION BY s."userId", g."keeperId"
  ORDER BY s.reps DESC, s."lastReview" DESC NULLS LAST, s."createdAt", s.id
) AS "survivorId"
FROM "UserCardState" s
JOIN (
  SELECT "dupId" AS "cardId", "keeperId" FROM "_card_merge"
  UNION
  SELECT "keeperId", "keeperId" FROM "_card_merge"
) g ON g."cardId" = s."cardId";

-- Reviews move to the surviving state before the others are deleted (deleting cascades).
UPDATE "ReviewLog" r
SET "userCardStateId" = sm."survivorId"
FROM "_state_merge" sm
WHERE r."userCardStateId" = sm."stateId" AND sm."stateId" <> sm."survivorId";

DELETE FROM "UserCardState" s
USING "_state_merge" sm
WHERE s.id = sm."stateId" AND sm."stateId" <> sm."survivorId";

UPDATE "UserCardState" s
SET "cardId" = sm."keeperId"
FROM "_state_merge" sm
WHERE s.id = sm."survivorId" AND s."cardId" <> sm."keeperId";

UPDATE "ReviewLog" r
SET "cardId" = m."keeperId"
FROM "_card_merge" m
WHERE r."cardId" = m."dupId";

-- Daily decks point at the kept card, once, in their original order.
UPDATE "DailyGenerationLog" l
SET "cardIds" = ARRAY(
  SELECT COALESCE(m."keeperId", u.id)
  FROM unnest(l."cardIds") WITH ORDINALITY AS u(id, ord)
  LEFT JOIN "_card_merge" m ON m."dupId" = u.id
  GROUP BY 1
  ORDER BY min(u.ord)
)
WHERE l."cardIds" && ARRAY(SELECT "dupId" FROM "_card_merge");

DELETE FROM "VocabularyCard" c
USING "_card_merge" m
WHERE c.id = m."dupId";

DROP INDEX "VocabularyCard_languageCode_lemma_partOfSpeech_key";

CREATE UNIQUE INDEX "VocabularyCard_languageCode_lemma_partOfSpeech_key"
  ON "VocabularyCard"("languageCode", "lemma", "partOfSpeech") NULLS NOT DISTINCT;

COMMIT;
