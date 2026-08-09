-- Proposta vs contratto per i contratti di oggi
SELECT
  c.id          AS contratto_id,
  g.nome,
  p.id          AS proposta_id,
  p.offerta,
  p.stipendio   AS proposta_stipendio,
  c."importoOperazione" AS contratto_stipendio,
  g.valore      AS valore_tm_attuale
FROM contratti c
JOIN giocatori g ON g.id = c."giocatoreId"
LEFT JOIN proposte_contratto_asta p ON p."contrattoId" = c.id
WHERE c.tipo = 'Acquisto'
  AND c."createdAt" >= '2026-07-08 00:00:00'
ORDER BY c.id;
