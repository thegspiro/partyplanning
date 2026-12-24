-- Gives parties made before RSVP forms existed the two questions new parties start with. Keep
-- in step with BUILTIN_FIELDS in src/rsvp/fields.ts.
INSERT INTO rsvp_fields
  (party_id, field_key, label, type, options, scope, sort_order, is_builtin, created_at)
SELECT p.id, f.field_key, f.label, 'textarea', JSON_OBJECT(), 'each_attendee', f.sort_order, TRUE,
       UTC_TIMESTAMP(3)
  FROM parties p
  JOIN (SELECT 'dietary' AS field_key, 'Food allergies or dietary needs' AS label, 1 AS sort_order
        UNION ALL
        SELECT 'accessibility', 'Accessibility needs', 2) f
 WHERE NOT EXISTS (SELECT 1 FROM rsvp_fields e WHERE e.party_id = p.id AND e.field_key = f.field_key);
