-- The invitation theme. NULL is the plain page without an opening. The settings hold only what
-- an admin changed; everything else keeps the template's own look.
ALTER TABLE parties ADD COLUMN theme_template VARCHAR(40) NULL;
ALTER TABLE parties ADD COLUMN theme_settings JSON NULL;
