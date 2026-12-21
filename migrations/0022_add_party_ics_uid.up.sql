-- Identifies the party in guests' calendars. Random, so it is unique across installations.
-- NULL only for a party saved by the previous release, which used its slug instead.
ALTER TABLE parties ADD COLUMN ics_uid CHAR(36) NULL;
