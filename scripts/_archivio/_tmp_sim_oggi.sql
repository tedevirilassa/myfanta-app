-- tutti i contratti Acquisto creati oggi (2026-07-08), completi
SELECT
  c.id,
  g.nome,
  ft.nome AS team,
  c."prezzoAcquisto"                                            AS pagato,
  c."importoOperazione"                                         AS stipendio_attuale,
  c."valoreGiocatore"                                           AS val_tm,
  ROUND(CAST(c."valoreGiocatore" AS numeric) * 0.10, 2)        AS stip_corretto,
  ROUND(CAST(c."importoOperazione" AS numeric)
      - CAST(c."valoreGiocatore"  AS numeric) * 0.10, 2)       AS delta
FROM contratti c
JOIN giocatori   g  ON g.id  = c."giocatoreId"
JOIN fanta_teams ft ON ft.id = c."fantaTeamId"
WHERE c.tipo = 'Acquisto'
  AND c."createdAt" >= '2026-07-08 00:00:00'
ORDER BY c.id;
