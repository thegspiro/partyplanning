-- The replies guests can give. A NULL label means the usual word.
ALTER TABLE parties ADD COLUMN offer_maybe BOOLEAN NOT NULL DEFAULT TRUE;
ALTER TABLE parties ADD COLUMN yes_label VARCHAR(60) NULL;
ALTER TABLE parties ADD COLUMN maybe_label VARCHAR(60) NULL;
ALTER TABLE parties ADD COLUMN no_label VARCHAR(60) NULL;
