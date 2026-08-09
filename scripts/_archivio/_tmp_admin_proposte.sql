SELECT id, email, nickname FROM users WHERE "isAdmin" = true ORDER BY id LIMIT 5;
SELECT p.id, g.nome, p.stipendio, p.status, p."createdAt"
FROM proposte_contratto_asta p
JOIN giocatori g ON g.id = p."giocatoreId"
WHERE p.status = 'PENDING' AND p."createdAt" >= '2026-07-08'
ORDER BY p.id;
