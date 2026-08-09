-- Chi è Marco e qual è il suo team?
SELECT u.id, u.nickname, u.email, ft.nome AS team, ft.id AS ftId
FROM users u
LEFT JOIN fanta_teams ft ON ft.id = (
  SELECT id FROM fanta_teams WHERE "userId"=u.id LIMIT 1
)
WHERE u.nickname ILIKE '%marco%' OR u.email ILIKE '%marco%';

-- Tutti i movimenti AGGIUSTAMENTO_MANUALE di oggi
SELECT m.id, ft.nome AS team, m.importo, m.causale, m."creditiPre", m."creditiPost",
  m."createdAt", LEFT(m.contesto,120) AS contesto_trunc
FROM movimenti_finanziari m
JOIN fanta_teams ft ON ft.id=m."fantaTeamId"
WHERE m."createdAt" >= '2026-07-08 00:00:00'
ORDER BY m."createdAt";
