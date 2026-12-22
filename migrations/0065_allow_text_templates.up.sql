-- Wording for messages that admins send themselves. They have an empty subject.
ALTER TABLE email_templates MODIFY kind ENUM('invite', 'update', 'reminder', 'custom', 'thank_you',
  'photos', 'text_invite', 'text_reminder') NOT NULL;
