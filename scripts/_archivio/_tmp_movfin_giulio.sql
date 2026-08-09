-- FantaTeamId di Giulio/Borsello e Tappina
SELECT ft.id, ft.nome, sf.id AS sf_id, sf.crediti FROM fanta_teams ft
JOIN fantapresidenti u ON u.id = ft."userId"
LEFT JOIN situazione_finanziaria sf ON sf."fantaTeamId" = ft.id
WHERE u.nickname = 'Giulio';

-- Tutti i movimenti finanziari per sfId=28
SELECT mf.id, mf."createdAt", mf.importo, mf.causale, mf."creditiPre", mf."creditiPost"
FROM movimenti_finanziari mf
WHERE mf."sfId" = 28
ORDER BY mf.id;
