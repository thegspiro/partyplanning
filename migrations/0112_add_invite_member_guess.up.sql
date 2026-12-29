-- An admin's own guess about whether someone will come. NULL means no guess. Guests never see it.
ALTER TABLE invite_members ADD COLUMN guess ENUM('likely', 'maybe', 'unlikely') NULL;
