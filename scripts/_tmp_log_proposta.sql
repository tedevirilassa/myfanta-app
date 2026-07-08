-- log asta-proposta di oggi con pre/post SF
SELECT
  l.id,
  l."createdAt",
  l.dettaglio::json->>'giocatoreNome'    AS giocatore,
  l.dettaglio::json->>'tipo'             AS tipo,
  (l.dettaglio::json->'sfPre'->>'crediti')::numeric   AS crediti_pre,
  (l.dettaglio::json->'sfPost'->>'crediti')::numeric  AS crediti_post,
  (l.dettaglio::json->'sfPre'->>'stipendi')::numeric  AS stipendi_pre,
  (l.dettaglio::json->'sfPost'->>'stipendi')::numeric AS stipendi_post,
  (l.dettaglio::json->>'stipendio')::numeric          AS stipendio_registrato,
  (l.dettaglio::json->>'prezzoAcquisto')::numeric     AS prezzo_acquisto,
  (l.dettaglio::json->>'stipendioPct')::numeric       AS pct
FROM log_azioni l
WHERE l."createdAt" >= '2026-07-08 00:00:00'
  AND l.dettaglio::json->>'tipo' = 'asta-proposta'
ORDER BY l.id;
