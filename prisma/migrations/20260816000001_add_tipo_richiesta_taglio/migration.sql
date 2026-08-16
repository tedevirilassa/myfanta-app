-- AddColumn: tipo su richieste_taglio
-- Valori: IMMEDIATO (default) | FINE_STAGIONE | NON_RINNOVO
ALTER TABLE "richieste_taglio" ADD COLUMN "tipo" VARCHAR(30) NOT NULL DEFAULT 'IMMEDIATO';
