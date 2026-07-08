-- Nomination attuali per presidente, per asta
SELECT
  u.nickname AS presidente,
  DATE(n."auctionDate") AS asta,
  COUNT(*) AS nominations
FROM nominations n
JOIN fantapresidenti u ON u.id = n."userId"
WHERE n.status != 'CANCELLED'
GROUP BY u.nickname, DATE(n."auctionDate")
ORDER BY asta DESC, nominations DESC;
