SELECT
  u.nickname AS presidente,
  n.status,
  COUNT(*) AS count,
  STRING_AGG(g.nome, ', ' ORDER BY g.nome) AS giocatori
FROM nominations n
JOIN fantapresidenti u ON u.id = n."userId"
JOIN giocatori g ON g.id = n."giocatoreId"
WHERE DATE(n."auctionDate") = '2026-07-06'
GROUP BY u.nickname, n.status
ORDER BY u.nickname, n.status;
