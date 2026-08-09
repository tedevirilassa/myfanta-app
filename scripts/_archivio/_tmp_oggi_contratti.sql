-- contratti Acquisto creati oggi (2026-07-08) con importoOperazione anomalo
SELECT c.id, g.nome, c."dataStipula", c.provenienza,
  c."prezzoAcquisto",
  c."importoOperazione"  AS stipendio_attuale,
  c."valoreGiocatore",
  ROUND(CAST(c."valoreGiocatore" AS numeric) * 0.10, 2) AS stipendio_corretto_10pct,
  ROUND(CAST(c."valoreGiocatore" AS numeric) * 0.05, 2) AS stipendio_corretto_5pct,
  c."createdAt"
FROM contratti c
JOIN giocatori g ON g.id = c."giocatoreId"
WHERE c.tipo = 'Acquisto'
  AND c."createdAt" >= '2026-07-08 00:00:00'
ORDER BY c.id;
