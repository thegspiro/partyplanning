-- While this is on, guests vote on the date and starts_at is only a placeholder.
ALTER TABLE parties ADD COLUMN date_vote_open BOOLEAN NOT NULL DEFAULT FALSE;
