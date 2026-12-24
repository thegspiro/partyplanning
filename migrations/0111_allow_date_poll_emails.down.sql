-- The lists of kinds stay as they are, because migration 0067 already made them hold every kind.
DELETE FROM email_templates WHERE kind IN ('date_poll', 'text_date_poll');
-- Emails that were sent stay in the history, as "something else".
UPDATE email_batches SET kind = 'custom' WHERE kind = 'date_poll';
UPDATE email_messages SET kind = 'custom' WHERE kind = 'date_poll';
