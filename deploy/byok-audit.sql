\set ON_ERROR_STOP on
\pset format unaligned
\pset tuples_only on
\pset fieldsep '|'

SET search_path TO pg_catalog, public;
SET row_security TO off;

BEGIN READ ONLY;
SET LOCAL statement_timeout = '10s';
SET LOCAL lock_timeout = '2s';
SELECT inet_client_addr() IS NULL AS local_socket,
       current_setting('transaction_read_only') = 'on' AS read_only
\gset
\if :local_socket
\else
  \warn 'Audit requires a local PostgreSQL socket'
  SELECT 1 / 0;
\endif
\if :read_only
\else
  \warn 'Audit requires a read-only transaction'
  SELECT 1 / 0;
\endif
ROLLBACK;

\if :reference
\else
  BEGIN READ ONLY;
  SET LOCAL statement_timeout = '10s';
  SET LOCAL lock_timeout = '2s';
  WITH allowed(table_name, column_name) AS (
    SELECT table_name, unnest(columns)
    FROM (VALUES
      ('LlmApiKey', ARRAY['userId']),
      ('User', ARRAY['id','deletedAt','createdAt']),
      ('UserSettings', ARRAY['preferredLlmProvider','preferredLlmModel','updatedAt']),
      ('_prisma_migrations', ARRAY['migration_name','checksum','finished_at','rolled_back_at']),
      ('OAuthAccount', ARRAY['provider']),
      ('RefreshToken', ARRAY['expiresAt']),
      ('Language', ARRAY['code','enabled']),
      ('VocabularyCard', ARRAY['id','createdAt','audioUrl','sourceProvider']),
      ('ExampleSentence', ARRAY['orderIndex','audioUrl']),
      ('CardTranslation', ARRAY['createdAt']),
      ('ExampleSentenceTranslation', ARRAY['createdAt']),
      ('UserCardState', ARRAY['state','reps','lapses','learningSteps']),
      ('ReviewLog', ARRAY['rating']),
      ('DailyGenerationLog', ARRAY['generationDate','provider','cardIds']),
      ('LlmUsageLog', ARRAY['purpose','promptTokens','completionTokens','latencyMs','success'])
    ) AS grants(table_name, columns)
  ), unexpected AS (
    SELECT c.oid, a.attnum
    FROM pg_class c JOIN pg_attribute a ON a.attrelid = c.oid
    LEFT JOIN allowed ON allowed.table_name = c.relname AND allowed.column_name = a.attname
    WHERE c.relnamespace = 'public'::regnamespace
      AND c.relkind IN ('r','p','v','m','f')
      AND a.attnum > 0 AND NOT a.attisdropped
      AND has_column_privilege(c.oid, a.attnum, 'SELECT') <> (allowed.column_name IS NOT NULL)
  )
  SELECT current_user = 'phase3_audit'
         AND current_setting('default_transaction_read_only') = 'on'
         AND has_database_privilege(current_user, current_database(), 'CONNECT')
         AND has_schema_privilege(current_user, 'public', 'USAGE')
         AND NOT has_schema_privilege(current_user, 'public', 'CREATE')
         AND NOT has_database_privilege(current_user, current_database(), 'CREATE')
         AND NOT EXISTS (SELECT FROM pg_roles r
           WHERE r.rolname <> current_user AND pg_has_role(current_user, r.oid, 'MEMBER'))
         AND EXISTS (SELECT FROM pg_roles
           WHERE rolname = current_user AND rolcanlogin AND rolconnlimit = 1 AND NOT (
             rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls))
         AND NOT EXISTS (SELECT FROM unexpected)
         AND NOT EXISTS (SELECT FROM pg_class c
           WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r','p','v','m','f')
             AND (has_table_privilege(c.oid, 'SELECT,DELETE,TRUNCATE,TRIGGER')
               OR has_any_column_privilege(c.oid, 'INSERT,UPDATE,REFERENCES')))
         AS permissions_match,
         has_database_privilege(current_user, current_database(), 'TEMPORARY') AS public_temp
  \gset
  \echo Effective permissions :permissions_match public-temp :public_temp
  \if :permissions_match
  \else
    \warn 'Audit role has unexpected effective permissions, including PUBLIC or role membership'
    SELECT 1 / 0;
  \endif
  ROLLBACK;
\endif

\if :pre_audit
-- Q1: 金鑰紀錄總數
BEGIN READ ONLY;
SET LOCAL statement_timeout = '10s';
SET LOCAL lock_timeout = '2s';
SELECT CASE WHEN count(*) < 4 THEN '<4' ELSE count(*)::text END AS key_rows
FROM public."LlmApiKey";
ROLLBACK;

-- Q2: 受影響使用者數（有一筆以上金鑰）
BEGIN READ ONLY;
SET LOCAL statement_timeout = '10s';
SET LOCAL lock_timeout = '2s';
SELECT CASE WHEN count(DISTINCT "userId") < 4 THEN '<4'
            ELSE count(DISTINCT "userId")::text END AS affected_users
FROM public."LlmApiKey";
ROLLBACK;

-- Q3: 固定 provider 類別 × model 空值狀態。只輸出至少四筆的分組
BEGIN READ ONLY;
SET LOCAL statement_timeout = '10s';
SET LOCAL lock_timeout = '2s';
WITH grouped AS (
  SELECT coalesce("preferredLlmProvider"::text, 'UNSET') AS provider,
         CASE WHEN "preferredLlmModel" IS NULL THEN 'UNSET'
              WHEN btrim("preferredLlmModel") = '' THEN 'BLANK'
              ELSE 'SET' END AS model_state,
         count(*) AS n
  FROM public."UserSettings"
  GROUP BY 1, 2
)
SELECT p.provider, m.model_state,
       CASE WHEN coalesce(g.n, 0) < 4 THEN '<4' ELSE g.n::text END AS settings_rows
FROM (VALUES ('OPENAI'), ('ANTHROPIC'), ('GOOGLE'), ('UNSET')) AS p(provider)
CROSS JOIN (VALUES ('UNSET'), ('BLANK'), ('SET')) AS m(model_state)
LEFT JOIN grouped g USING (provider, model_state)
ORDER BY 1, 2;
ROLLBACK;

-- Q4: 軟刪除帳號之金鑰，與外鍵孤兒警訊
BEGIN READ ONLY;
SET LOCAL statement_timeout = '10s';
SET LOCAL lock_timeout = '2s';
WITH counts AS (
  SELECT count(*) FILTER (WHERE u."deletedAt" IS NOT NULL) AS deleted_rows,
         count(DISTINCT k."userId") FILTER (WHERE u."deletedAt" IS NOT NULL) AS deleted_users,
         count(*) FILTER (WHERE u.id IS NULL) AS orphan_rows
  FROM public."LlmApiKey" k LEFT JOIN public."User" u ON u.id = k."userId"
)
SELECT CASE WHEN deleted_rows < 4 THEN '<4' ELSE deleted_rows::text END AS rows,
       CASE WHEN deleted_users < 4 THEN '<4' ELSE deleted_users::text END AS users,
       (orphan_rows = 0) AS no_orphans
FROM counts
\gset deleted_
\echo Q4 :deleted_rows :deleted_users :deleted_no_orphans
\if :deleted_no_orphans
\else
  \warn 'Q4: dangling key references'
  SELECT 1 / 0;
\endif
ROLLBACK;
\endif

-- Q5a: 待移除物件的入向／出向相依與 SQL DDL event triggers
BEGIN READ ONLY;
SET LOCAL statement_timeout = '10s';
SET LOCAL lock_timeout = '2s';
WITH targets AS (
  SELECT 'pg_class'::regclass AS classid, to_regclass('public."LlmApiKey"') AS objid,
         0::smallint AS subid
  UNION ALL
  SELECT 'pg_class'::regclass, a.attrelid, a.attnum
  FROM pg_attribute a
  WHERE a.attrelid = 'public."UserSettings"'::regclass
    AND NOT a.attisdropped AND a.attnum > 0
    AND a.attname IN ('preferredLlmProvider', 'preferredLlmModel')
), edges AS (
  SELECT DISTINCT d.*
  FROM pg_depend d JOIN targets t ON
    (d.classid = t.classid AND d.objid = t.objid AND (t.subid = 0 OR d.objsubid = t.subid))
    OR
    (d.refclassid = t.classid AND d.refobjid = t.objid
       AND (t.subid = 0 OR d.refobjsubid = t.subid))
), manifest AS (
  -- PostgreSQL builds TOAST relation names from OIDs, which change on restore.
  SELECT concat_ws('|', e.deptype,
                   o.type, CASE WHEN o.type = 'toast table' THEN '<toast>' ELSE o.identity END,
                   r.type, CASE WHEN r.type = 'toast table' THEN '<toast>' ELSE r.identity END) AS entry
  FROM edges e
  CROSS JOIN LATERAL pg_identify_object(e.classid, e.objid, e.objsubid) o
  CROSS JOIN LATERAL pg_identify_object(e.refclassid, e.refobjid, e.refobjsubid) r
  UNION ALL
  SELECT concat_ws('|', 'event_trigger', evtname, evtevent, evtenabled, evttags,
                   evtfoid::regprocedure::text) FROM pg_event_trigger
)
SELECT (SELECT count(*) FROM targets WHERE objid IS NOT NULL AND subid = 0) AS key_tables,
       (SELECT count(*) FROM targets WHERE subid > 0) AS settings_columns,
       (SELECT count(*) FROM edges WHERE classid = 'pg_constraint'::regclass) AS constraint_edges,
       (SELECT count(*) FROM edges WHERE classid = 'pg_rewrite'::regclass) AS view_rule_edges,
       (SELECT count(*) FROM edges WHERE classid = 'pg_trigger'::regclass) AS trigger_edges,
       coalesce(md5(string_agg(entry, E'\n' ORDER BY entry COLLATE "C")), md5('')) AS signature
FROM manifest
\gset deps_
\echo Q5a :deps_key_tables :deps_settings_columns :deps_constraint_edges :deps_view_rule_edges :deps_trigger_edges
\if :reference
  \echo dependencies :deps_signature
\else
  SELECT :'deps_signature' = :'expected_dependencies'
         AND :deps_key_tables::integer = :key_tables::integer
         AND :deps_settings_columns::integer = :settings_columns::integer AS matches
  \gset
  \if :matches
  \else
    \warn 'Q5a: unexpected BYOK objects or dependency state'
    SELECT 1 / 0;
  \endif
\endif
ROLLBACK;

-- Q5b: public Schema 物件、欄位、約束、索引、View、Trigger 與 Enum
BEGIN READ ONLY;
SET LOCAL statement_timeout = '10s';
SET LOCAL lock_timeout = '2s';
WITH rel AS (
  SELECT c.* FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public' AND c.relkind IN ('r','p','v','m','f','S')
), manifest AS (
  SELECT concat_ws('|', 'relation', r.relname, r.relkind, r.relrowsecurity,
                   CASE WHEN r.relkind IN ('v','m') THEN pg_get_viewdef(r.oid) END) AS entry
  FROM rel r
  UNION ALL
  SELECT concat_ws('|', 'column', r.relname, a.attname,
                   format_type(a.atttypid, a.atttypmod), a.attnotnull,
                   pg_get_expr(d.adbin, d.adrelid), a.attidentity, a.attgenerated)
  FROM rel r JOIN pg_attribute a ON a.attrelid = r.oid
  LEFT JOIN pg_attrdef d ON d.adrelid = r.oid AND d.adnum = a.attnum
  WHERE a.attnum > 0 AND NOT a.attisdropped
  UNION ALL
  SELECT concat_ws('|', 'constraint', r.relname, c.conname,
                   pg_get_constraintdef(c.oid), c.convalidated)
  FROM rel r JOIN pg_constraint c ON c.conrelid = r.oid
  UNION ALL
  SELECT concat_ws('|', 'index', pg_get_indexdef(i.indexrelid), i.indisvalid,
                   i.indisready, i.indnullsnotdistinct)
  FROM rel r JOIN pg_index i ON i.indrelid = r.oid
  UNION ALL
  SELECT concat_ws('|', 'trigger', r.relname, pg_get_triggerdef(t.oid), t.tgenabled)
  FROM rel r JOIN pg_trigger t ON t.tgrelid = r.oid WHERE NOT t.tgisinternal
  UNION ALL
  SELECT concat_ws('|', 'enum', t.typname, e.enumsortorder, e.enumlabel)
  FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid
  JOIN pg_namespace n ON n.oid = t.typnamespace WHERE n.nspname = 'public'
)
SELECT count(*) AS catalog_entries,
       md5(string_agg(entry, E'\n' ORDER BY entry COLLATE "C")) AS signature
FROM manifest
\gset schema_
\echo Q5b :schema_catalog_entries
\if :reference
  \echo schema :schema_signature
\else
  SELECT :'schema_signature' = :'expected_schema' AS matches
  \gset
  \if :matches
  \else
    \warn 'Q5b: unexpected catalog state'
    SELECT 1 / 0;
  \endif
\endif
ROLLBACK;

-- Q6: Migration history，只用成功且未被 rollback 的紀錄比對
BEGIN READ ONLY;
SET LOCAL statement_timeout = '10s';
SET LOCAL lock_timeout = '2s';
WITH h AS (
  SELECT migration_name, checksum, finished_at, rolled_back_at
  FROM public."_prisma_migrations"
), active AS (
  SELECT migration_name, checksum FROM h
  WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL
)
SELECT count(*) AS applied,
       (SELECT count(*) FROM h WHERE finished_at IS NULL AND rolled_back_at IS NULL) AS unresolved,
       (SELECT count(*) FROM h WHERE rolled_back_at IS NOT NULL) AS rolled_back,
       ((count(*) = :'migration_count'::integer)
         AND count(*) = count(DISTINCT migration_name)
         AND coalesce(md5(string_agg(migration_name || ':' || checksum, E'\n'
                   ORDER BY migration_name COLLATE "C")) = :'migration_manifest', false))
         AS history_matches
FROM active
\gset history_
\echo Q6 :history_applied :history_unresolved :history_rolled_back
SELECT :history_unresolved::integer = 0
  AND :history_rolled_back::integer = :reviewed_rolled_back::integer
  AND :'history_history_matches'::boolean AS matches
\gset
\if :matches
\else
  \warn 'Q6: unapplied, failed, or unexpected migration history'
  SELECT 1 / 0;
\endif
ROLLBACK;

-- Q7a: 停寫後的業務資料基準
BEGIN READ ONLY;
SET LOCAL statement_timeout = '10s';
SET LOCAL lock_timeout = '2s';
\echo Q7a
SELECT
  (SELECT count("createdAt") FROM public."User") AS users,
  (SELECT count(provider) FROM public."OAuthAccount") AS oauth_accounts,
  (SELECT count("expiresAt") FROM public."RefreshToken") AS refresh_tokens,
  (SELECT count("updatedAt") FROM public."UserSettings") AS settings,
  (SELECT count(enabled) FROM public."Language") AS languages,
  (SELECT count("createdAt") FROM public."VocabularyCard") AS cards,
  (SELECT count("createdAt") FROM public."CardTranslation") AS card_translations,
  (SELECT count("orderIndex") FROM public."ExampleSentence") AS examples,
  (SELECT count("createdAt") FROM public."ExampleSentenceTranslation") AS example_translations,
  (SELECT count("audioUrl") FROM public."VocabularyCard") AS card_audio_refs,
  (SELECT count("audioUrl") FROM public."ExampleSentence") AS example_audio_refs,
  (SELECT count("sourceProvider") FROM public."VocabularyCard") AS card_source_refs,
  (SELECT count(state) FROM public."UserCardState") AS card_states,
  (SELECT count(rating) FROM public."ReviewLog") AS reviews,
  (SELECT count("generationDate") FROM public."DailyGenerationLog") AS decks,
  (SELECT count(provider) FROM public."DailyGenerationLog") AS deck_provider_refs,
  (SELECT count(purpose) FROM public."LlmUsageLog") AS usage_rows;
ROLLBACK;

-- Q7b: FSRS、卡組與使用量的聚合不變量
BEGIN READ ONLY;
SET LOCAL statement_timeout = '10s';
SET LOCAL lock_timeout = '2s';
\echo Q7b
SELECT
  (SELECT coalesce(sum(reps), 0) FROM public."UserCardState") AS reps,
  (SELECT coalesce(sum(lapses), 0) FROM public."UserCardState") AS lapses,
  (SELECT coalesce(sum("learningSteps"), 0) FROM public."UserCardState") AS learning_steps,
  (SELECT coalesce(sum(cardinality("cardIds")), 0) FROM public."DailyGenerationLog") AS deck_cards,
  (SELECT count(*) FROM public."DailyGenerationLog" g
     CROSS JOIN LATERAL unnest(g."cardIds") AS ids(card_id)
     WHERE NOT EXISTS (SELECT 1 FROM public."VocabularyCard" c WHERE c.id = ids.card_id))
    AS broken_deck_refs,
  (SELECT coalesce(sum("promptTokens"), 0) FROM public."LlmUsageLog") AS prompt_tokens,
  (SELECT coalesce(sum("completionTokens"), 0) FROM public."LlmUsageLog") AS completion_tokens,
  (SELECT coalesce(sum("latencyMs"), 0) FROM public."LlmUsageLog") AS latency_ms,
  (SELECT count(*) FILTER (WHERE success) FROM public."LlmUsageLog") AS successful_usage;
ROLLBACK;

-- The entrypoint's seed only inserts missing built-in languages. The release audit requires
-- all seven to exist already, so restarting after the migration leaves these rows unchanged.
BEGIN READ ONLY;
SET LOCAL statement_timeout = '10s';
SET LOCAL lock_timeout = '2s';
SELECT (SELECT count(*) FROM public."Language" WHERE code IN
         ('de-DE','en-US','ja-JP','pt-PT','zh-TW','fr-FR','es-ES')) = 7 AS seed_complete,
       NOT EXISTS (SELECT FROM public."DailyGenerationLog" g
         CROSS JOIN LATERAL unnest(g."cardIds") AS ids(card_id)
         WHERE NOT EXISTS (SELECT FROM public."VocabularyCard" c WHERE c.id = ids.card_id))
         AS deck_refs_valid
\gset
SELECT :'seed_complete'::boolean AND :'deck_refs_valid'::boolean AS matches
\gset
\if :matches
\else
  \warn 'Q7: incomplete built-in language seed or dangling deck refs'
  SELECT 1 / 0;
\endif
ROLLBACK;
