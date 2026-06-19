-- Check which Hellas Verona / Verona players have active contracts
SELECT g.id, g.nome, g.squadra,
       c.id AS contratto_id
FROM giocatori g
LEFT JOIN contratti c ON c."giocatoreId" = g.id AND c.valido = true
WHERE g.squadra IN ('Hellas Verona','Verona')
ORDER BY g.nome, g.squadra;
