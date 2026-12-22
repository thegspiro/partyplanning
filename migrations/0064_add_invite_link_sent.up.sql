-- When an admin last passed the link on themselves, for example by text message.
ALTER TABLE invites ADD COLUMN link_sent_at DATETIME(3) NULL;
