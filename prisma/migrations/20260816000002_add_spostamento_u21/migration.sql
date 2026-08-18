-- AlterTable: spostamento InRosa → U21 nel mercato P2P (Caso 1 esteso)
ALTER TABLE "trattative_mercato" ADD COLUMN "spostamentoU21Id" INTEGER;
ALTER TABLE "trattative_mercato" ADD CONSTRAINT "tm_spostamento_u21_fkey"
  FOREIGN KEY ("spostamentoU21Id") REFERENCES "giocatori"("id") ON DELETE SET NULL ON UPDATE CASCADE;
