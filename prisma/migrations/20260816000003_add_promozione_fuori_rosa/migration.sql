-- AlterTable: promozione fuori rosa → in rosa lato venditore (Caso 1 cessione)
ALTER TABLE "trattative_mercato" ADD COLUMN "promozioneFuoriRosaId" INTEGER;
ALTER TABLE "trattative_mercato" ADD CONSTRAINT "tm_promozione_fuori_rosa_fkey"
  FOREIGN KEY ("promozioneFuoriRosaId") REFERENCES "giocatori"("id") ON DELETE SET NULL ON UPDATE CASCADE;
