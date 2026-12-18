-- Provision once as the database operator after approval, on the target database.
\set ON_ERROR_STOP on
BEGIN;
CREATE ROLE phase3_audit LOGIN CONNECTION LIMIT 1 PASSWORD NULL
  NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
ALTER ROLE phase3_audit SET default_transaction_read_only = on;
ALTER ROLE phase3_audit SET statement_timeout = '10s';
ALTER ROLE phase3_audit SET lock_timeout = '2s';
ALTER ROLE phase3_audit SET idle_in_transaction_session_timeout = '15s';
GRANT CONNECT ON DATABASE anki_sprache TO phase3_audit;
GRANT USAGE ON SCHEMA public TO phase3_audit;
GRANT SELECT ("userId") ON public."LlmApiKey" TO phase3_audit;
GRANT SELECT (id, "deletedAt", "createdAt") ON public."User" TO phase3_audit;
GRANT SELECT ("preferredLlmProvider", "preferredLlmModel", "updatedAt")
  ON public."UserSettings" TO phase3_audit;
GRANT SELECT (migration_name, checksum, finished_at, rolled_back_at)
  ON public."_prisma_migrations" TO phase3_audit;
GRANT SELECT (provider) ON public."OAuthAccount" TO phase3_audit;
GRANT SELECT ("expiresAt") ON public."RefreshToken" TO phase3_audit;
GRANT SELECT (code, enabled) ON public."Language" TO phase3_audit;
GRANT SELECT (id, "createdAt", "audioUrl", "sourceProvider")
  ON public."VocabularyCard" TO phase3_audit;
GRANT SELECT ("orderIndex", "audioUrl") ON public."ExampleSentence" TO phase3_audit;
GRANT SELECT ("createdAt") ON public."CardTranslation", public."ExampleSentenceTranslation" TO phase3_audit;
GRANT SELECT (state, reps, lapses, "learningSteps") ON public."UserCardState" TO phase3_audit;
GRANT SELECT (rating) ON public."ReviewLog" TO phase3_audit;
GRANT SELECT ("generationDate", provider, "cardIds") ON public."DailyGenerationLog" TO phase3_audit;
GRANT SELECT (purpose, "promptTokens", "completionTokens", "latencyMs", success)
  ON public."LlmUsageLog" TO phase3_audit;
COMMIT;
