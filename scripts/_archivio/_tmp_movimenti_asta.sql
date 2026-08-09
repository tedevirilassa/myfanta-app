-- movimenti finanziari ACQUISTO_ASTA di oggi, con contesto JSON per identificare il giocatore
SELECT
  m.id,
  m."fantaTeamId",
  ft.nome AS team,
  m.importo,
  m."creditiPre",
  m."creditiPost",
  m.causale,
  m."createdAt",
  m.contesto
FROM movimenti_finanziari m
JOIN fanta_teams ft ON ft.id = m."fantaTeamId"
WHERE m.causale = 'ACQUISTO_ASTA'
  AND m."createdAt" >= '2026-07-08 00:00:00'
ORDER BY m."fantaTeamId", m."createdAt";
