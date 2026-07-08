-- 1. Stato attuale contratto Gila e Muharemovic
SELECT c.id, g.nome, c."importoOperazione", c."valoreGiocatore",
  ROUND(CAST(c."valoreGiocatore" AS numeric)*0.10,2) AS stip_corretto
FROM contratti c JOIN giocatori g ON g.id=c."giocatoreId"
WHERE c.id IN (684,687);

-- 2. Movimenti recenti di Meteora FC e Como Supersonics (oggi)
SELECT m.id, ft.nome AS team, m.importo, m.causale, m."creditiPre", m."creditiPost", m."createdAt",
  m.contesto
FROM movimenti_finanziari m
JOIN fanta_teams ft ON ft.id=m."fantaTeamId"
WHERE ft.nome IN ('Meteora FC','Como Supersonics')
  AND m."createdAt" >= '2026-07-08 00:00:00'
ORDER BY m."createdAt";
