-- Aggiunge all'enum CausaleFinanziaria le causali mancanti usate dal codice:
--   INCASSO_BOTTEGHINO        (job botteghino, giornata)
--   RICOMPRA_CLAUSOLA_ACQUISTO (ricompra clausola — team che paga)
--   RICOMPRA_CLAUSOLA_VENDITA  (ricompra clausola — team che incassa)
ALTER TYPE "CausaleFinanziaria" ADD VALUE IF NOT EXISTS 'RICOMPRA_CLAUSOLA_ACQUISTO';
ALTER TYPE "CausaleFinanziaria" ADD VALUE IF NOT EXISTS 'RICOMPRA_CLAUSOLA_VENDITA';
ALTER TYPE "CausaleFinanziaria" ADD VALUE IF NOT EXISTS 'INCASSO_BOTTEGHINO';
