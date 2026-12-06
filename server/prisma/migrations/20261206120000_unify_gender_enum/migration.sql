-- Unify the Gender enum into language-neutral grammatical gender.
--
-- Before: DER/DIE/DAS (German stored its article) mixed with MASCULINE/FEMININE
-- (Romance languages). After: MASCULINE/FEMININE/NEUTER for every language; the
-- article is derived from (languageCode, gender) in `shared/languages/articles.ts`.
--
-- Postgres cannot drop enum values, so the type is rebuilt and the only column
-- using it ("VocabularyCard"."gender") is converted in place:
--   DER → MASCULINE, DIE → FEMININE, DAS → NEUTER, everything else unchanged.
-- German audio is unaffected: its object key hashes the spoken text ("der Zug"),
-- not the gender value.

CREATE TYPE "Gender_new" AS ENUM ('MASCULINE', 'FEMININE', 'NEUTER');

ALTER TABLE "VocabularyCard"
  ALTER COLUMN "gender" TYPE "Gender_new"
  USING (
    CASE "gender"::text
      WHEN 'DER' THEN 'MASCULINE'
      WHEN 'DIE' THEN 'FEMININE'
      WHEN 'DAS' THEN 'NEUTER'
      ELSE "gender"::text
    END
  )::"Gender_new";

DROP TYPE "Gender";
ALTER TYPE "Gender_new" RENAME TO "Gender";
