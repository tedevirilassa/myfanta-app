-- Dati dell'asta del 19 giugno 2026
SELECT 'nominations' AS tabella, COUNT(*) AS righe FROM nominations WHERE "auctionDate" BETWEEN '2026-06-19' AND '2026-06-20'
UNION ALL
SELECT 'offerte_asta', COUNT(*) FROM offerte_asta WHERE "auctionDate" BETWEEN '2026-06-19' AND '2026-06-20'
UNION ALL
SELECT 'proposte_contratto_asta', COUNT(*) FROM proposte_contratto_asta WHERE "auctionDate" BETWEEN '2026-06-19' AND '2026-06-20'
UNION ALL
SELECT 'contratti_data_stipula', COUNT(*) FROM contratti WHERE "dataStipula" BETWEEN '2026-06-19' AND '2026-06-20' AND tipo = 'Acquisto';
