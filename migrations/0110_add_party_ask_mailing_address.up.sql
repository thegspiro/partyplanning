-- Whether guests are asked for their mailing address.
ALTER TABLE parties ADD COLUMN ask_mailing_address BOOLEAN NOT NULL DEFAULT FALSE;
