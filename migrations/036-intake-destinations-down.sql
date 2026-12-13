-- Roll back 036 (WP-589 D18 stage 2). Drops the destination list and its revision counters;
-- the quick-notes consent in note_inbox (034) was never changed and keeps working.
-- WARNING: once the list is wired to a settings tool, this erases every destination people
-- enabled or switched off there; export the table first.
BEGIN;
DROP TABLE IF EXISTS knowledge.intake_destination_revisions;
DROP TABLE IF EXISTS knowledge.intake_destinations;
COMMIT;
