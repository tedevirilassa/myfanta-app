-- Confronta: quanto è stato caricato sulla SF (dal log) vs. quanto doveva essere
-- per ogni proposta asta di oggi
SELECT
  la.id          AS log_id,
  la."createdAt",
  la.dettaglio::json->>'giocatoreNome'               AS giocatore,
  ft.nome                                            AS team,
  (la.dettaglio::json->>'prezzoAcquisto')::numeric   AS prezzo_acquisto,
  (la.dettaglio::json->>'stipendio')::numeric        AS stip_caricato,
  (la.dettaglio::json->>'stipendioPct')::numeric     AS pct,
  g.valore                                           AS valore_tm_ora,
  ROUND(g.valore::numeric * 0.10, 2)                 AS stip_corretto,
  ROUND((la.dettaglio::json->>'stipendio')::numeric
      - g.valore::numeric * 0.10, 2)                 AS delta,
  c.id                                               AS contratto_id,
  c."importoOperazione"                              AS contratto_importo
FROM log_azioni la
JOIN giocatori g ON g.nome = la.dettaglio::json->>'giocatoreNome'
LEFT JOIN fanta_teams ft
  ON ft.id = (la.dettaglio::json->>'fantaTeamId')::int
LEFT JOIN contratti c
  ON c."giocatoreId" = g.id
  AND c.tipo = 'Acquisto'
  AND c."createdAt" >= '2026-07-08 00:00:00'
WHERE la."createdAt" >= '2026-07-08 00:00:00'
  AND la.dettaglio::json->>'tipo' = 'asta-proposta'
ORDER BY la.id;
