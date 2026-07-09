-- SF attuale di Giulio
SELECT sf.id, sf."nomePresidente", sf.crediti, sf.stipendi, sf.patrimonio, sf."updatedAt"
FROM situazione_finanziaria sf
JOIN fanta_teams ft ON ft.id = sf."fantaTeamId"
JOIN fantapresidenti u ON u.id = ft."userId"
WHERE u.nickname = 'Giulio';

-- Ultimi log sulla SF di Giulio (cerca per entitaId = sf.id)
SELECT la.id, la."createdAt", la.azione, la.entita,
  (la.dettaglio::json->>'tipo') AS tipo,
  (la.dettaglio::json->'post'->>'crediti')::numeric AS crediti_post,
  (la.dettaglio::json->'sfPost'->>'crediti')::numeric AS sf_post_crediti
FROM log_azioni la
WHERE la."createdAt" >= '2026-07-08 17:00:00'
  AND (la.entita = 'situazione_finanziaria' OR la.entita = 'contratto' OR la.dettaglio::json->>'tipo' ILIKE '%acquist%')
ORDER BY la.id DESC LIMIT 20;
