-- Stato proposte di Gila e Muharemovic
SELECT p.id, g.nome, ft.nome AS team, p.offerta, p.stipendio, p."costoTotale", p.status,
  c.id AS contratto_id, c."importoOperazione"
FROM proposte_contratto_asta p
JOIN giocatori g ON g.id=p."giocatoreId"
JOIN fanta_teams ft ON ft.id=p."fantaTeamId"
LEFT JOIN contratti c ON c.id=p."contrattoId"
WHERE p.id IN (11, 22);

-- Movimenti di tutti i team della lega (qualsiasi data) che hanno causale AGGIUSTAMENTO
SELECT m.id, ft.nome AS team, m.importo, m.causale, m."createdAt", LEFT(m.contesto,120) AS ctx
FROM movimenti_finanziari m
JOIN fanta_teams ft ON ft.id=m."fantaTeamId"
WHERE m.causale = 'AGGIUSTAMENTO_MANUALE'
ORDER BY m."createdAt" DESC
LIMIT 20;
