-- Valore TM bloccato al momento della nomination (prezzo base dell'asta).
ALTER TABLE "nominations" ADD COLUMN IF NOT EXISTS "valoreNomina" DECIMAL(10,2);
