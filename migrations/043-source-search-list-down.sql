-- Reverts 043. Deploy the code that does not read the table first: the current code fails every
-- read and every rebuild of personal sources without it. Explicit listings are lost; the next
-- deploy of 043 rebuilds only the legacy rows.
BEGIN;

DROP TABLE IF EXISTS knowledge.source_search_list;

COMMIT;
