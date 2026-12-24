-- The reminder guests get shortly before the party, once they said yes. The lists also hold
-- date_poll and text_date_poll, which the date poll adds in 0111, so that neither migration
-- drops the other's kinds, whichever runs last.
ALTER TABLE email_templates MODIFY kind ENUM('invite', 'update', 'reminder', 'custom', 'thank_you',
  'photos', 'text_invite', 'text_reminder', 'confirmation', 'coming', 'date_poll',
  'text_date_poll') NOT NULL;
ALTER TABLE email_batches MODIFY kind ENUM('invite', 'update', 'reminder', 'custom', 'thank_you',
  'photos', 'coming', 'date_poll') NOT NULL;
ALTER TABLE email_messages MODIFY kind ENUM('invite', 'update', 'reminder', 'custom', 'thank_you',
  'photos', 'admin', 'confirmation', 'coming', 'date_poll') NOT NULL;
