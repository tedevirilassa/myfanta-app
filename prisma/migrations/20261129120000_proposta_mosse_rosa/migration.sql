-- Mosse di rosa dichiarate dal presidente su un acquisto a MERCATO CHIUSO
-- (svincolo di giocatori inattivi / spostamenti interni verso U21), eseguite
-- alla decorrenza insieme all'ingresso del giocatore acquistato.

CREATE TABLE "proposta_mosse_rosa" (
    "id" SERIAL NOT NULL,
    "propostaId" INTEGER NOT NULL,
    "tipo" TEXT NOT NULL,
    "contrattoId" INTEGER,
    "giocatoreId" INTEGER NOT NULL,
    "daCategoria" "CategoriaRosa",
    "aCategoria" "CategoriaRosa",
    "importo" DECIMAL(10,2),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "proposta_mosse_rosa_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "proposta_mosse_rosa_propostaId_tipo_giocatoreId_key"
    ON "proposta_mosse_rosa"("propostaId", "tipo", "giocatoreId");

CREATE INDEX "proposta_mosse_rosa_propostaId_idx"
    ON "proposta_mosse_rosa"("propostaId");

ALTER TABLE "proposta_mosse_rosa"
    ADD CONSTRAINT "proposta_mosse_rosa_propostaId_fkey"
    FOREIGN KEY ("propostaId") REFERENCES "proposte_contratto_asta"("id")
    ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "proposta_mosse_rosa"
    ADD CONSTRAINT "proposta_mosse_rosa_contrattoId_fkey"
    FOREIGN KEY ("contrattoId") REFERENCES "contratti"("id")
    ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "proposta_mosse_rosa"
    ADD CONSTRAINT "proposta_mosse_rosa_giocatoreId_fkey"
    FOREIGN KEY ("giocatoreId") REFERENCES "giocatori"("id")
    ON DELETE RESTRICT ON UPDATE CASCADE;
