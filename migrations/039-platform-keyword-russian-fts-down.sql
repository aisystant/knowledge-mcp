-- Rollback of migration 039: restores the function body of migration 029; grants are kept.

BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '10s';
SET LOCAL search_path = pg_catalog, pg_temp;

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
  SELECT c.legacy_id AS id, c.source_uri AS filename,
         CASE WHEN length(c.content) > 2000
              THEN left(c.content, 2000) || E'\n\n...[truncated; use get_document for the full document]'
              ELSE c.content END AS content,
         c.source, c.source_kind AS source_type,
         CASE
           WHEN c.source_uri ILIKE p_pattern THEN 1.0
           WHEN p_entity_pattern IS NOT NULL
                AND c.source_uri ILIKE p_entity_pattern
                AND p_section_pattern IS NOT NULL
                AND c.content ILIKE p_section_pattern THEN 0.98
           WHEN c.source_uri ILIKE p_entity_pattern AND p_entity_pattern IS NOT NULL THEN 0.95
           WHEN c.content ILIKE p_pattern THEN 0.90
           WHEN c.search_vector @@ plainto_tsquery('simple', p_fts_query) THEN 0.8
           ELSE 0.5
         END AS score,
         CASE WHEN c.source_uri ILIKE p_pattern THEN 0 ELSE 1 END AS sort_path_priority,
         length(c.content) AS sort_content_length
  FROM public.knowledge_chunk AS c
  WHERE c.account_id IS NULL
    AND (c.content ILIKE p_pattern
         OR c.source_uri ILIKE p_pattern
         OR c.search_vector @@ plainto_tsquery('simple', p_fts_query)
         OR (p_entity_pattern IS NOT NULL AND c.source_uri ILIKE p_entity_pattern))
    AND (p_source IS NULL OR c.source = p_source)
    AND (p_source_kind IS NULL OR c.source_kind = p_source_kind)
  ORDER BY score DESC, sort_path_priority, sort_content_length DESC
  LIMIT LEAST(20, GREATEST(1, COALESCE(p_limit, 5)))
$candidates$;

COMMIT;
