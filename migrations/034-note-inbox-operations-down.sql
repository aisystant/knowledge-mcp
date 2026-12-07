-- Roll back 034 (WP-262 F4 stage 2). Drops the notes inbox setting and the operation log;
-- notes already written stay in the people's own repositories.
DROP TABLE IF EXISTS knowledge.note_operations;
DROP TABLE IF EXISTS knowledge.note_inbox;
