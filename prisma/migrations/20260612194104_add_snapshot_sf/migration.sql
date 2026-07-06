-- CreateTable: snapshot_sf + snapshot_sf_righe
-- (Applied to DB 2026-06-12; reconstructed for history alignment)

CREATE TABLE IF NOT EXISTS "snapshot_sf" (
    "id"        SERIAL NOT NULL,
    "stagione"  TEXT NOT NULL,
    "label"     TEXT,
    "trigger"   TEXT NOT NULL,
    "note"      TEXT,
    "adminId"   INTEGER,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "snapshot_sf_pkey" PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "snapshot_sf_righe" (
    "id"                 SERIAL NOT NULL,
    "snapshotId"         INTEGER NOT NULL,
    "sfId"               INTEGER,
    "fantaTeamId"        INTEGER,
    "nomePresidente"     TEXT NOT NULL,
    "valoreRose"         DECIMAL(10,2) NOT NULL,
    "crediti"            DECIMAL(10,2) NOT NULL,
    "patrimonio"         DECIMAL(10,2) NOT NULL,
    "giocatoriTesserati" INTEGER NOT NULL,
    "etaMedia"           DECIMAL(5,2) NOT NULL,
    "stipendi"           DECIMAL(10,2) NOT NULL,
    "montePrestiti"      DECIMAL(10,2) NOT NULL,
    "ultimoPlusMinus"    DECIMAL(10,2) NOT NULL,
    CONSTRAINT "snapshot_sf_righe_pkey" PRIMARY KEY ("id")
);
