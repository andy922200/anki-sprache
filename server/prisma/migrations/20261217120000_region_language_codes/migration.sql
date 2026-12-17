BEGIN;

DO $$
DECLARE
  mapping RECORD;
BEGIN
  FOR mapping IN SELECT * FROM (VALUES
    ('pt', 'pt-PT'), ('de', 'de-DE'), ('en', 'en-US'),
    ('ja', 'ja-JP'), ('fr', 'fr-FR'), ('es', 'es-ES')
  ) AS codes(old_code, new_code)
  LOOP
    IF EXISTS (SELECT 1 FROM "Language" WHERE code = mapping.old_code)
       AND EXISTS (SELECT 1 FROM "Language" WHERE code = mapping.new_code) THEN
      RAISE EXCEPTION 'Both old and new language codes exist: %, %', mapping.old_code, mapping.new_code;
    END IF;

    UPDATE "Language" SET code = mapping.new_code WHERE code = mapping.old_code;
    UPDATE "DailyGenerationLog" SET "languageCode" = mapping.new_code
      WHERE "languageCode" = mapping.old_code;
  END LOOP;
END $$;

COMMIT;
