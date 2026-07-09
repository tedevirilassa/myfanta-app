SELECT la.id, la."createdAt",
  la.dettaglio::json->>'tipo' AS tipo,
  (la.dettaglio::json->'pre'->>'crediti')::numeric AS pre_crediti,
  (la.dettaglio::json->'post'->>'crediti')::numeric AS post_crediti,
  la.dettaglio::json->>'giocatoreNome' AS giocatore
FROM log_azioni la
WHERE la.id IN (3784, 3795, 103, 112);
