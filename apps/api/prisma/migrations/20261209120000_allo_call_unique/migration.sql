-- Un appel Allo n'est enregistré qu'une fois : unicité de metadata.callId
-- pour les activités APPEL de source ALLO (vérifié avant : aucun doublon en prod le 2026-12-08).
CREATE UNIQUE INDEX IF NOT EXISTS "activites_allo_call_id_key"
  ON "activites" ((metadata->>'callId'))
  WHERE source = 'ALLO' AND type = 'APPEL' AND metadata ? 'callId';
