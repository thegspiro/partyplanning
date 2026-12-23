-- Emails that were sent stay in the history, as "something else". If the date poll (0111) is
-- installed, undo that one first.
DELETE FROM email_templates WHERE kind = 'coming';
ALTER TABLE email_templates MODIFY kind ENUM('invite', 'update', 'reminder', 'custom', 'thank_you',
  'photos', 'text_invite', 'text_reminder', 'confirmation') NOT NULL;
UPDATE email_batches SET kind = 'custom' WHERE kind = 'coming';
ALTER TABLE email_batches MODIFY kind ENUM('invite', 'update', 'reminder', 'custom', 'thank_you',
  'photos') NOT NULL;
UPDATE email_messages SET kind = 'custom' WHERE kind = 'coming';
ALTER TABLE email_messages MODIFY kind ENUM('invite', 'update', 'reminder', 'custom', 'thank_you',
  'photos', 'admin', 'confirmation') NOT NULL;
