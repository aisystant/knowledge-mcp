-- WP-560 F29. Run against the knowledge database AFTER deploying the worker that treats keyword
-- scores below 0.8 as partial; an older worker would answer entity-code queries with them.
-- Signature, result columns and grants of the function from migration 029 are unchanged.
-- knowledge_chunk.search_vector holds Russian stems, while 029 queried it with the 'simple'
-- configuration, so inflected words never matched and natural phrases returned nothing.
-- If no chunk holds every word of the query, chunks with at least half of them (and at
-- least two) are returned with a score of at most 0.5, against 0.8 and more for a full match.
-- Rollback: migrations/040-platform-keyword-russian-fts-down.sql.

BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '10s';
SET LOCAL search_path = pg_catalog, pg_temp;

DO $preflight$
DECLARE
  vector_source text;
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = current_user AND rolbypassrls) THEN
    RAISE EXCEPTION 'keyword candidate function requires a BYPASSRLS owner';
  END IF;
  IF to_regprocedure('public.search_platform_keyword_candidates(text,text,text,text,text,text,integer)') IS NULL THEN
    RAISE EXCEPTION 'migration 029 must be applied first';
  END IF;
  SELECT pg_get_expr(d.adbin, d.adrelid) INTO vector_source
  FROM pg_attribute a
  JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
  WHERE a.attrelid = 'public.knowledge_chunk'::regclass
    AND a.attname = 'search_vector' AND a.attgenerated = 's';
  IF vector_source IS NULL OR vector_source NOT LIKE '%to_tsvector(''russian''::regconfig%' THEN
    RAISE EXCEPTION 'knowledge_chunk.search_vector is not generated with the russian configuration: %', vector_source;
  END IF;
END
$preflight$;

CREATE OR REPLACE FUNCTION public.search_platform_keyword_candidates(
  p_pattern text,
  p_entity_pattern text,
  p_section_pattern text,
  p_fts_query text,
  p_source text,
  p_source_kind text,
  p_limit integer
)
RETURNS TABLE (
  id bigint,
  filename text,
  content text,
  source text,
  source_type text,
  score numeric,
  sort_path_priority integer,
  sort_content_length integer
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $candidates$
  WITH phrase_match AS MATERIALIZED (
    SELECT c.chunk_uuid,
           CASE
             WHEN c.source_uri ILIKE p_pattern THEN 1.0
             WHEN p_entity_pattern IS NOT NULL
                  AND c.source_uri ILIKE p_entity_pattern
                  AND p_section_pattern IS NOT NULL
                  AND c.content ILIKE p_section_pattern THEN 0.98
             WHEN c.source_uri ILIKE p_entity_pattern AND p_entity_pattern IS NOT NULL THEN 0.95
             ELSE 0.90
           END AS score,
           CASE WHEN c.source_uri ILIKE p_pattern THEN 0 ELSE 1 END AS path_priority,
           length(c.content) AS content_length
    FROM public.knowledge_chunk AS c
    WHERE c.account_id IS NULL
      AND (c.content ILIKE p_pattern
           OR c.source_uri ILIKE p_pattern
           OR (p_entity_pattern IS NOT NULL AND c.source_uri ILIKE p_entity_pattern))
      AND (p_source IS NULL OR c.source = p_source)
      AND (p_source_kind IS NULL OR c.source_kind = p_source_kind)
    ORDER BY score DESC, path_priority, content_length DESC
    LIMIT LEAST(20, GREATEST(1, COALESCE(p_limit, 5)))
  ),
  -- Common words match most of the corpus: 2000 candidates bound the time of the ranking.
  -- Beyond that the choice among equally matching chunks is arbitrary.
  stem_match AS MATERIALIZED (
    SELECT candidate.chunk_uuid, 0.8 AS score, 1 AS path_priority, candidate.content_length
    FROM (
      SELECT c.chunk_uuid, length(c.content) AS content_length
      FROM public.knowledge_chunk AS c
      WHERE c.account_id IS NULL
        AND c.search_vector @@ plainto_tsquery('russian', p_fts_query)
        AND (p_source IS NULL OR c.source = p_source)
        AND (p_source_kind IS NULL OR c.source_kind = p_source_kind)
      LIMIT 2000
    ) AS candidate
    WHERE NOT EXISTS (SELECT FROM phrase_match WHERE phrase_match.chunk_uuid = candidate.chunk_uuid)
    ORDER BY content_length DESC, candidate.chunk_uuid
    LIMIT LEAST(20, GREATEST(1, COALESCE(p_limit, 5)))
  ),
  -- The stems are already Russian; 'simple' only turns each one into a query as it is.
  -- Eight longest stems describe a phrase and bound the combinations below to 70.
  words AS MATERIALIZED (
    SELECT plainto_tsquery('simple', lexeme) AS word, length(lexeme) AS weight,
           row_number() OVER (ORDER BY length(lexeme) DESC, lexeme)::integer AS position
    FROM unnest(tsvector_to_array(to_tsvector('russian', p_fts_query))) AS lexeme
    ORDER BY position
    LIMIT 8
  ),
  -- "At least half of the words" as one index condition, so that the candidate limit
  -- can only drop chunks that qualify and never turns a non-empty answer into an empty one.
  half_of_words AS MATERIALIZED (
    SELECT string_agg(combination.query, ' | ')::tsquery AS query
    FROM (SELECT count(*)::integer AS total FROM words) AS size
    CROSS JOIN LATERAL generate_series(1, (1 << size.total) - 1) AS mask
    CROSS JOIN LATERAL (
      SELECT '(' || string_agg(words.word::text, ' & ') || ')' AS query, count(*) AS chosen
      FROM words WHERE mask & (1 << (words.position - 1)) <> 0
    ) AS combination
    WHERE size.total > 2
      AND combination.chosen = (size.total + 1) / 2
      AND NOT EXISTS (SELECT FROM phrase_match) AND NOT EXISTS (SELECT FROM stem_match)
  ),
  -- The longest stem is usually the rarest: chunks that have it come first, otherwise
  -- chunks sharing only common words could use up the candidate limit.
  partial_candidates AS (
    SELECT candidate.*
    FROM half_of_words
    CROSS JOIN LATERAL (
      SELECT half_of_words.query && word AS query FROM words WHERE position = 1
      UNION ALL
      SELECT half_of_words.query && !! word FROM words WHERE position = 1
    ) AS branch
    CROSS JOIN LATERAL (
      SELECT c.chunk_uuid, c.search_vector, length(c.content) AS content_length
      FROM public.knowledge_chunk AS c
      WHERE c.account_id IS NULL
        AND c.search_vector @@ branch.query
        AND (p_source IS NULL OR c.source = p_source)
        AND (p_source_kind IS NULL OR c.source_kind = p_source_kind)
      LIMIT 1000
    ) AS candidate
  ),
  partial_match AS (
    SELECT candidate.chunk_uuid,
           round(0.25 + 0.25 * matched.share, 3) AS score,
           1 AS path_priority,
           candidate.content_length
    FROM partial_candidates AS candidate
    CROSS JOIN LATERAL (
      SELECT sum(weight) FILTER (WHERE candidate.search_vector @@ words.word)::numeric / sum(weight) AS share
      FROM words
    ) AS matched
    ORDER BY score DESC, candidate.content_length DESC, candidate.chunk_uuid
    LIMIT LEAST(20, GREATEST(1, COALESCE(p_limit, 5)))
  ),
  ranked AS (
    SELECT * FROM phrase_match
    UNION ALL
    SELECT * FROM stem_match
    UNION ALL
    SELECT * FROM partial_match
  )
  SELECT c.legacy_id AS id, c.source_uri AS filename,
         CASE WHEN length(c.content) > 2000
              THEN left(c.content, 2000) || E'\n\n...[truncated; use get_document for the full document]'
              ELSE c.content END AS content,
         c.source, c.source_kind AS source_type,
         ranked.score,
         ranked.path_priority AS sort_path_priority,
         ranked.content_length AS sort_content_length
  FROM ranked
  JOIN public.knowledge_chunk AS c USING (chunk_uuid)
  WHERE c.account_id IS NULL
  ORDER BY ranked.score DESC, ranked.path_priority, ranked.content_length DESC
  LIMIT LEAST(20, GREATEST(1, COALESCE(p_limit, 5)))
$candidates$;

COMMIT;
