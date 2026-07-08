BEGIN;

DELETE FROM offerte_asta
WHERE "auctionDate" BETWEEN '2026-06-19' AND '2026-06-20';

DELETE FROM nominations
WHERE "auctionDate" BETWEEN '2026-06-19' AND '2026-06-20';

COMMIT;

-- Verifica
SELECT 'nominations rimaste' AS check, COUNT(*) FROM nominations WHERE "auctionDate" BETWEEN '2026-06-19' AND '2026-06-20'
UNION ALL
SELECT 'offerte rimaste', COUNT(*) FROM offerte_asta WHERE "auctionDate" BETWEEN '2026-06-19' AND '2026-06-20';
