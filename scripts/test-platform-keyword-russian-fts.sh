#!/usr/bin/env bash
# Migration 039 (WP-560 F29) against a disposable LOCAL PostgreSQL with pg_trgm.
# Creates and drops its own database; only a loopback host or a socket directory is accepted.
#   PGHOST=/tmp/pg PGPORT=55439 PGUSER=test_admin scripts/test-platform-keyword-russian-fts.sh
set -euo pipefail

case "${PGHOST:-}" in
  /* | 127.0.0.1 | ::1) ;;
  *) echo "PGHOST must be a local socket directory or a loopback address" >&2; exit 1 ;;
esac
migrations="$(cd "$(dirname "$0")/../migrations" && pwd)"
database="keyword_fts_test_$$"
sql() { psql -X -q -At -v ON_ERROR_STOP=1 -d "$database" "$@" 2>&1; }

psql -X -q -d postgres -c "CREATE DATABASE $database"
trap 'psql -X -q -d postgres -c "DROP DATABASE $database"' EXIT

sql <<'SQL'
CREATE EXTENSION pg_trgm;
DO $$ BEGIN
  IF to_regrole('knowledge_app_reader') IS NULL THEN CREATE ROLE knowledge_app_reader NOLOGIN; END IF;
END $$;
CREATE TABLE public.knowledge_chunk (
  chunk_uuid uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  legacy_id bigint, source_uri text, content text, source text, source_kind text, account_id text,
  search_vector tsvector GENERATED ALWAYS AS (to_tsvector('russian', coalesce(content, ''))) STORED
);
INSERT INTO public.knowledge_chunk (legacy_id, source_uri, content, source, source_kind, account_id) VALUES
  (1, 'role.md', 'Роль — функциональное место, агент — система. Роль отличается от агента тем, что остаётся.', 'a', 'pack', NULL),
  (2, 'week.md', 'Приоритеты недели: сначала главное. Когда дел слишком много, часть убрать.', 'a', 'pack', NULL),
  (3, 'method.md', 'Агент выполняет метод.', 'b', 'ds', NULL),
  (4, 'calendar.md', 'Расписание встреч на неделю.', 'b', 'ds', NULL),
  (5, 'private.md', 'Приоритеты недели: выбрать главное, дел слишком много.', 'a', 'pack', 'someone');
SQL

export PGOPTIONS='-c client_min_messages=warning'
failures=0
expect() {  # <query> <expected "id:score ..."> [source]
  local actual
  actual=$(sql -v q="$1" -v s="${3:-}" <<'SQL'
SELECT coalesce(string_agg(id || ':' || round(score, 2), ' ' ORDER BY score DESC, id), '')
FROM public.search_platform_keyword_candidates('%' || :'q' || '%', NULL, NULL, :'q', nullif(:'s', ''), NULL, 10);
SQL
  )
  if [ "$actual" != "$2" ]; then
    echo "FAIL: '$1' ${3:+(source $3) }expected '$2', got '$actual'" >&2
    failures=$((failures + 1))
  fi
}

sql -f "$migrations/029-platform-keyword-candidates.sql"
expect 'агенты методы' ''
sql -f "$migrations/039-platform-keyword-russian-fts.sql"

expect 'агент метод' '3:0.80'
expect 'агентами методами' '3:0.80'
expect 'чем роль отличается от агента' '1:0.80'
expect 'чем роль отличается от агента' '' b
expect 'как выбрать главное на неделю, если дел слишком много' '2:0.45'
expect 'Агент выполняет' '3:0.90'
expect 'week.md' '2:1.00'
expect 'расписание ядерного реактора' ''
expect 'и в на с по' ''
expect "a'b \\ & | ! :*" ''

# Common words alone must neither hide a rarer match nor let a private row through.
sql <<'SQL'
INSERT INTO public.knowledge_chunk (legacy_id, source_uri, content, source, source_kind, account_id)
SELECT 1000 + n, 'bulk/' || n, 'Агент и метод, заметка ' || n, 'bulk', 'ds', NULL FROM generate_series(1, 5000) AS n;
INSERT INTO public.knowledge_chunk (legacy_id, source_uri, content, source, source_kind, account_id) VALUES
  (6, 'rare.md', 'Квазиупорядочивание у агента.', 'a', 'pack', NULL),
  (7, 'secret-name.md', 'Трансцендентность подстрокой', 'a', 'pack', 'someone');
SQL
first=$(sql -c "SELECT id FROM public.search_platform_keyword_candidates('%нет%', NULL, NULL, 'агент метод квазиупорядочивание', NULL, NULL, 20) LIMIT 1")
[ "$first" = 6 ] || { echo "FAIL: the rarer match is not first: '$first'" >&2; failures=$((failures + 1)); }
expect 'агент метод квазиупорядочивание трансцендентность эпифеноменальность' ''
expect 'агент квазиупорядочивание трансцендентность' '6:0.41'
expect 'Трансцендентность подстрокой' ''
expect 'secret-name.md' ''

grants=$(sql -c "SELECT string_agg(grantee, ',' ORDER BY grantee) FROM information_schema.routine_privileges
  WHERE routine_name = 'search_platform_keyword_candidates' AND grantee <> current_user")
[ "$grants" = knowledge_app_reader ] || { echo "FAIL: function grants changed: $grants" >&2; failures=$((failures + 1)); }

sql -f "$migrations/039-platform-keyword-russian-fts-down.sql"
expect 'агенты методы' ''

sql -c "ALTER TABLE public.knowledge_chunk DROP COLUMN search_vector;
  ALTER TABLE public.knowledge_chunk ADD COLUMN search_vector tsvector GENERATED ALWAYS AS (to_tsvector('simple', coalesce(content, ''))) STORED;"
if sql -f "$migrations/039-platform-keyword-russian-fts.sql" >/dev/null; then
  echo "FAIL: migration accepted a column built with another configuration" >&2
  failures=$((failures + 1))
fi

[ "$failures" -eq 0 ] || exit 1
echo "platform keyword search: all checks passed"
