-- CreateTable: richieste_movimento_rosa (Caso 2: infortuni, Caso 3: mercato real-time)
CREATE TABLE "richieste_movimento_rosa" (
    "id" SERIAL NOT NULL,
    "fantaTeamId" INTEGER NOT NULL,
    "tipo" TEXT NOT NULL,
    "stato" TEXT NOT NULL DEFAULT 'PENDING',
    "giocatoreEntraId" INTEGER NOT NULL,
    "giocatoreEsceId" INTEGER NOT NULL,
    "note" TEXT,
    "adminNote" TEXT,
    "adminId" INTEGER,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "processedAt" TIMESTAMP(3),
    CONSTRAINT "richieste_movimento_rosa_pkey" PRIMARY KEY ("id")
);

ALTER TABLE "richieste_movimento_rosa" ADD CONSTRAINT "rmr_fantaTeam_fkey"
  FOREIGN KEY ("fantaTeamId") REFERENCES "fanta_teams"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "richieste_movimento_rosa" ADD CONSTRAINT "rmr_entra_fkey"
  FOREIGN KEY ("giocatoreEntraId") REFERENCES "giocatori"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "richieste_movimento_rosa" ADD CONSTRAINT "rmr_esce_fkey"
  FOREIGN KEY ("giocatoreEsceId") REFERENCES "giocatori"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "richieste_movimento_rosa" ADD CONSTRAINT "rmr_admin_fkey"
  FOREIGN KEY ("adminId") REFERENCES "fantapresidenti"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AlterTable: spostamento inline nel mercato (Caso 1)
ALTER TABLE "trattative_mercato" ADD COLUMN "spostamentoFuoriRosaId" INTEGER;
ALTER TABLE "trattative_mercato" ADD CONSTRAINT "tm_spostamento_fkey"
  FOREIGN KEY ("spostamentoFuoriRosaId") REFERENCES "giocatori"("id") ON DELETE SET NULL ON UPDATE CASCADE;
