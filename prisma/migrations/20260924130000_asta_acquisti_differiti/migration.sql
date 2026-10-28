-- Acquisti d'asta a mercato CHIUSO (Art. 20 del regolamento):
-- il prezzo si paga subito, mentre contratto + stipendio + inserimento in rosa
-- diventano effettivi all'apertura del mercato standard (differitaAl).
ALTER TABLE "proposte_contratto_asta" ADD COLUMN IF NOT EXISTS "differitaAl" TIMESTAMP(3);
ALTER TABLE "proposte_contratto_asta" ADD COLUMN IF NOT EXISTS "taglioContrattoId" INTEGER;
CREATE INDEX IF NOT EXISTS "proposte_contratto_asta_differitaAl_status_idx" ON "proposte_contratto_asta"("differitaAl", "status");
