SELECT id, "fantaTeamId", importo, "createdAt", contesto::json->>'tipo' AS tipo
FROM movimenti_finanziari
WHERE causale = 'AGGIUSTAMENTO_MANUALE'
  AND "createdAt" >= '2026-07-08 00:00:00'
ORDER BY id DESC LIMIT 20;
