-- Set only on reminders the app sent on its own: the day of the deadline or party it was about,
-- in the party's time zone. Nobody gets a second one for the same day.
ALTER TABLE email_messages ADD COLUMN reminder_for DATE NULL;
