-- Scambio P2P: permuta tra due presidenti eseguita come due cessioni atomiche
-- con eventuali mosse di assestamento della rosa.

CREATE TYPE "StatoScambio" AS ENUM ('PENDING', 'COMPLETED', 'REJECTED', 'CANCELLED', 'EXPIRED');

CREATE TABLE "scambi" (
    "id" SERIAL NOT NULL,
    "proponenteId" INTEGER NOT NULL,
    "controparteId" INTEGER NOT NULL,
    "stato" "StatoScambio" NOT NULL DEFAULT 'PENDING',
    "nota" TEXT,
    "motivoRifiuto" TEXT,
    "scadenzaAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "scambi_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "scambi_controparteId_stato_idx" ON "scambi"("controparteId", "stato");
CREATE INDEX "scambi_proponenteId_stato_idx" ON "scambi"("proponenteId", "stato");

CREATE TABLE "scambio_lati" (
    "id" SERIAL NOT NULL,
    "scambioId" INTEGER NOT NULL,
    "daTeamId" INTEGER NOT NULL,
    "aTeamId" INTEGER NOT NULL,
    "giocatoreId" INTEGER NOT NULL,
    "importoOfferta" DECIMAL(10,2),
    "valoreRiferimento" DECIMAL(10,2) NOT NULL,
    "anniContratto" INTEGER,
    "categoriaProposta" "CategoriaRosa",
    "contrattoNuovoId" INTEGER,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "scambio_lati_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "scambio_lati_scambioId_aTeamId_key" ON "scambio_lati"("scambioId", "aTeamId");

CREATE TABLE "scambio_movimenti" (
    "id" SERIAL NOT NULL,
    "scambioId" INTEGER NOT NULL,
    "fantaTeamId" INTEGER NOT NULL,
    "giocatoreId" INTEGER NOT NULL,
    "daCategoria" TEXT NOT NULL,
    "aCategoria" TEXT NOT NULL,

    CONSTRAINT "scambio_movimenti_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "scambio_movimenti_scambioId_fantaTeamId_idx" ON "scambio_movimenti"("scambioId", "fantaTeamId");

ALTER TABLE "scambio_lati" ADD CONSTRAINT "scambio_lati_scambioId_fkey"
    FOREIGN KEY ("scambioId") REFERENCES "scambi"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "scambio_movimenti" ADD CONSTRAINT "scambio_movimenti_scambioId_fkey"
    FOREIGN KEY ("scambioId") REFERENCES "scambi"("id") ON DELETE CASCADE ON UPDATE CASCADE;
