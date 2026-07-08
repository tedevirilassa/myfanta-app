DELETE FROM nominations
WHERE id IN (37, 38, 46, 47, 48, 50, 57, 58, 59);

-- Verifica conteggi finali
SELECT u.nickname, COUNT(*) AS nominations
FROM nominations n
JOIN fantapresidenti u ON u.id = n."userId"
WHERE n.status != 'CANCELLED'
  AND DATE(n."auctionDate") = '2026-07-06'
GROUP BY u.nickname
ORDER BY nominations DESC;
