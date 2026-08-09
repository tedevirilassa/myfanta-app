-- Elimina i MovimentoFinanziario di tipo fix-stipendio-asta-oggi creati oggi
-- (sono ridondanti: i log entry originali sono già stati corretti)
DELETE FROM movimenti_finanziari
WHERE causale = 'AGGIUSTAMENTO_MANUALE'
  AND "createdAt" >= '2026-07-08 11:00:00'
  AND contesto::json->>'tipo' = 'fix-stipendio-asta-oggi'
RETURNING id, "fantaTeamId", importo, "createdAt";
