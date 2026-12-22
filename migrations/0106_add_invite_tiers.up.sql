-- A second-tier invite is held back, and its link does not work, until released_at is set.
ALTER TABLE invites ADD COLUMN tier TINYINT UNSIGNED NOT NULL DEFAULT 1;
ALTER TABLE invites ADD COLUMN released_at DATETIME(3) NULL;
