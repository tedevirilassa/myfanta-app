-- Dettaglio completo log 4318
SELECT la.dettaglio FROM log_azioni la WHERE la.id = 4318;

-- SF di Giulio: storia degli update
SELECT la.id, la."createdAt", la.azione,
  (la.dettaglio::json->'movimento'->'crediti'->>'prima')::numeric AS cred_prima,
  (la.dettaglio::json->'movimento'->'crediti'->>'dopo')::numeric AS cred_dopo,
  (la.dettaglio::json->'sfPre'->>'crediti')::numeric AS sf_pre_cred,
  (la.dettaglio::json->'sfPost'->>'crediti')::numeric AS sf_post_cred
FROM log_azioni la
WHERE la.entita = 'situazione_finanziaria' AND la."entitaId" = 28
ORDER BY la.id DESC LIMIT 15;
