-- Log asta-proposta per Giulio/Borsello e Tappina (sfId=28)
SELECT la.id, la."createdAt",
  la.dettaglio::json->>'tipo' AS tipo,
  la.dettaglio::json->>'giocatoreNome' AS giocatore,
  (la.dettaglio::json->>'prezzoAcquisto')::numeric AS prezzo,
  (la.dettaglio::json->>'stipendio')::numeric AS stipendio,
  (la.dettaglio::json->>'cTot')::numeric AS ctot,
  (la.dettaglio::json->'sfPre'->>'crediti')::numeric AS cred_pre,
  (la.dettaglio::json->'sfPost'->>'crediti')::numeric AS cred_post,
  (la.dettaglio::json->>'sfId')::int AS sf_id
FROM log_azioni la
WHERE la.dettaglio::json->>'tipo' = 'asta-proposta'
  AND (la.dettaglio::json->>'sfId')::int = 28
ORDER BY la.id;

-- Tutti i log SF id=28 in ordine cronologico
SELECT la.id, la."createdAt", la.azione,
  la.dettaglio::json->>'tipo' AS tipo,
  (la.dettaglio::json->'movimento'->'crediti'->>'prima')::numeric AS mv_prima,
  (la.dettaglio::json->'movimento'->'crediti'->>'dopo')::numeric AS mv_dopo,
  (la.dettaglio::json->'sfPre'->>'crediti')::numeric AS sf_pre,
  (la.dettaglio::json->'sfPost'->>'crediti')::numeric AS sf_post
FROM log_azioni la
WHERE la.entita = 'situazione_finanziaria' AND la."entitaId" = 28
ORDER BY la.id;
