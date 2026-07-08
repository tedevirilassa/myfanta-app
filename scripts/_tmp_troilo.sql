SELECT c.id, g.nome, c.tipo, c.valido, c."importoOperazione", c."valoreGiocatore", c."createdAt"
FROM contratti c
JOIN giocatori g ON g.id = c."giocatoreId"
WHERE g.nome ILIKE '%Troilo%'
ORDER BY c.id DESC LIMIT 3;
