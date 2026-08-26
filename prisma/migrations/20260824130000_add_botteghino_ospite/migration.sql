-- AlterTable: botteghino distribuito anche alla squadra ospite (entrambe le compagini)
ALTER TABLE "botteghino_calendario" ADD COLUMN "ospiteIncluso" BOOLEAN NOT NULL DEFAULT false;
