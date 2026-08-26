-- CreateTable
CREATE TABLE "botteghino_calendario" (
    "id" SERIAL NOT NULL,
    "stagione" TEXT NOT NULL,
    "competizione" TEXT NOT NULL DEFAULT 'Campionato',
    "giornata" TEXT NOT NULL,
    "casa" TEXT NOT NULL,
    "ospite" TEXT NOT NULL,
    "data" TEXT NOT NULL,
    "accreditato" BOOLEAN NOT NULL DEFAULT false,
    "accreditatoAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "botteghino_calendario_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "botteghino_calendario_stagione_data_casa_competizione_key" ON "botteghino_calendario"("stagione", "data", "casa", "competizione");

-- CreateIndex
CREATE INDEX "botteghino_calendario_data_idx" ON "botteghino_calendario"("data");

-- CreateIndex
CREATE INDEX "botteghino_calendario_stagione_idx" ON "botteghino_calendario"("stagione");
