-- The most people who can say yes. NULL means no maximum.
ALTER TABLE parties ADD COLUMN max_headcount SMALLINT UNSIGNED NULL;
