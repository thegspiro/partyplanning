-- How food is served, NULL when the party page does not mention it, and whether guests see
-- what others are bringing.
ALTER TABLE parties ADD COLUMN serving_style ENUM('plated', 'buffet', 'potluck', 'mixed') NULL;
ALTER TABLE parties ADD COLUMN show_potluck BOOLEAN NOT NULL DEFAULT FALSE;
