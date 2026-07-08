DELETE FROM movimenti_finanziari
WHERE id BETWEEN 185 AND 200
  AND causale = 'AGGIUSTAMENTO_MANUALE'
  AND contesto::json->>'tipo' = 'fix-stipendio-asta-oggi'
RETURNING id, "fantaTeamId", importo;
