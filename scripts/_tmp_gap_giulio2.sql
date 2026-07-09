-- Contratti creati oggi per Giulio/Borsello e Tappina
SELECT c.id, g.nome, c."prezzoAcquisto", c."importoOperazione", c."createdAt", ft.nome AS team
FROM contratti c
JOIN giocatori g ON g.id = c."giocatoreId"
JOIN fanta_teams ft ON ft.id = c."fantaTeamId"
WHERE c."createdAt" >= '2026-07-08 15:00:00'
  AND ft.nome ILIKE '%bors%'
ORDER BY c.id;

-- Tutti i log di oggi (qualsiasi tipo)
SELECT la.id, la."createdAt", la.azione, la.entita, la."entitaId",
  LEFT(la.dettaglio, 100) AS det_preview
FROM log_azioni la
WHERE la."createdAt" >= '2026-07-08 15:40:00'
ORDER BY la.id DESC LIMIT 20;
