SELECT c.id, g.nome, c."dataStipula", c.provenienza,
  c."prezzoAcquisto", c."importoOperazione", c."valoreGiocatore",
  ROUND(CAST(c."valoreGiocatore" AS numeric) * 0.10, 2) AS stip10,
  ROUND(CAST(c."valoreGiocatore" AS numeric) * 0.05, 2) AS stip5,
  ROUND(CAST(c."prezzoAcquisto"  AS numeric) * 0.10, 2) AS pag10,
  ROUND(CAST(c."prezzoAcquisto"  AS numeric) * 0.05, 2) AS pag5
FROM contratti c
JOIN giocatori g ON g.id = c."giocatoreId"
WHERE c.valido = true
  AND c.tipo = 'Acquisto'
  AND c."valoreGiocatore" IS NOT NULL
  AND c."importoOperazione" IS NOT NULL
  AND ABS(CAST(c."importoOperazione" AS numeric) - CAST(c."valoreGiocatore" AS numeric) * 0.10) > 0.02
  AND ABS(CAST(c."importoOperazione" AS numeric) - CAST(c."valoreGiocatore" AS numeric) * 0.05) > 0.02
ORDER BY c.id;
