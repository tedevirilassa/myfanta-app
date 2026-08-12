-- AlterTable: aggiunge scadenzaClausola a contratti e trattative_mercato
ALTER TABLE "contratti" ADD COLUMN "scadenzaClausola" TIMESTAMP(3);
ALTER TABLE "trattative_mercato" ADD COLUMN "scadenzaClausola" TIMESTAMP(3);
