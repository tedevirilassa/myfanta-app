-- Mostra i duplicati da eliminare
SELECT n.id, u.nickname, g.nome, n.status, n."auctionDate"
FROM nominations n
JOIN fantapresidenti u ON u.id = n."userId"
JOIN giocatori g ON g.id = n."giocatoreId"
WHERE n.id NOT IN (
  SELECT MIN(id)
  FROM nominations
  WHERE status != 'CANCELLED'
  GROUP BY "userId", "giocatoreId", "auctionDate"
)
AND n.status != 'CANCELLED'
ORDER BY u.nickname, g.nome;
