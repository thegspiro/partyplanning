-- Once migration 0067 is there too, this must keep 'coming', 'date_poll' and 'text_date_poll' in
-- the lists, because 0067 adds them first. The migration tests fail until it does.
DELETE FROM email_templates WHERE kind IN ('date_poll', 'text_date_poll');
ALTER TABLE email_templates MODIFY kind ENUM('invite', 'update', 'reminder', 'custom', 'thank_you',
  'photos', 'text_invite', 'text_reminder', 'confirmation') NOT NULL;
-- Emails that were sent stay in the history, as "something else".
UPDATE email_batches SET kind = 'custom' WHERE kind = 'date_poll';
ALTER TABLE email_batches MODIFY kind ENUM('invite', 'update', 'reminder', 'custom', 'thank_you',
  'photos') NOT NULL;
UPDATE email_messages SET kind = 'custom' WHERE kind = 'date_poll';
ALTER TABLE email_messages MODIFY kind ENUM('invite', 'update', 'reminder', 'custom', 'thank_you',
  'photos', 'admin', 'confirmation') NOT NULL;
