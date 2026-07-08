-- admin user ID
SELECT id, email, nickname FROM utenti WHERE "isAdmin" = true ORDER BY id LIMIT 5;
-- proposta Troilo con qualsiasi status
SELECT p.id, g.nome, p.stipendio, p.status FROM proposte_contratto_asta p
JOIN giocatori g ON g.id = p."giocatoreId"
WHERE g.nome ILIKE '%Troilo%' AND p."createdAt" >= '2026-07-08';
