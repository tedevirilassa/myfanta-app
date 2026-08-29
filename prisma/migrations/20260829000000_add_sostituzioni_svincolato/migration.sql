-- CreateTable
CREATE TABLE "sostituzioni_svincolato" (
    "id" SERIAL NOT NULL,
    "fantaTeamId" INTEGER NOT NULL,
    "giocatoreId" INTEGER NOT NULL,
    "ruolo" CHAR(1) NOT NULL,
    "contrattoId" INTEGER,
    "stato" TEXT NOT NULL DEFAULT 'PENDING',
    "sostitutoId" INTEGER,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "resolvedAt" TIMESTAMP(3),

    CONSTRAINT "sostituzioni_svincolato_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "sostituzioni_svincolato_fantaTeamId_stato_idx" ON "sostituzioni_svincolato"("fantaTeamId", "stato");

-- AddForeignKey
ALTER TABLE "sostituzioni_svincolato" ADD CONSTRAINT "sostituzioni_svincolato_fantaTeamId_fkey" FOREIGN KEY ("fantaTeamId") REFERENCES "fanta_teams"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sostituzioni_svincolato" ADD CONSTRAINT "sostituzioni_svincolato_giocatoreId_fkey" FOREIGN KEY ("giocatoreId") REFERENCES "giocatori"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sostituzioni_svincolato" ADD CONSTRAINT "sostituzioni_svincolato_sostitutoId_fkey" FOREIGN KEY ("sostitutoId") REFERENCES "giocatori"("id") ON DELETE SET NULL ON UPDATE CASCADE;
