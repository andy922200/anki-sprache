-- The native language is Traditional Chinese, now coded as 'zh-TW' (was 'zh') so that regional
-- variants can be told apart later. "Language"."code" is referenced with ON UPDATE CASCADE, so
-- renaming the row moves every user setting and translation over with it.
--
-- Idempotent: nothing happens when 'zh' is already gone or 'zh-TW' already exists.

UPDATE "Language"
SET "code" = 'zh-TW'
WHERE "code" = 'zh'
  AND NOT EXISTS (SELECT 1 FROM "Language" WHERE "code" = 'zh-TW');

-- AlterTable
ALTER TABLE "UserSettings" ALTER COLUMN "nativeLanguageCode" SET DEFAULT 'zh-TW',
ALTER COLUMN "uiLanguage" SET DEFAULT 'ZH_TW';
