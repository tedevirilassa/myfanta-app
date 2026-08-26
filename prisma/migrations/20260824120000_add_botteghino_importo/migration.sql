-- AlterTable: importo per singolo trofeo (Coppa Gianni 1M, Campionato 2M, ...)
-- NULL → si usa il parametro globale botteghino_importo
ALTER TABLE "botteghino_calendario" ADD COLUMN "importo" TEXT;
