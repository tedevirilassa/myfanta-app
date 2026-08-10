-- CreateTable
CREATE TABLE IF NOT EXISTS "notifica_preferenze" (
    "id" SERIAL NOT NULL,
    "userId" INTEGER NOT NULL,
    "tipo" TEXT NOT NULL,
    "canale" TEXT NOT NULL DEFAULT 'banner',

    CONSTRAINT "notifica_preferenze_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "notifica_preferenze_userId_tipo_key" ON "notifica_preferenze"("userId", "tipo");

-- AddForeignKey
DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.table_constraints
    WHERE constraint_name = 'notifica_preferenze_userId_fkey'
  ) THEN
    ALTER TABLE "notifica_preferenze" ADD CONSTRAINT "notifica_preferenze_userId_fkey"
      FOREIGN KEY ("userId") REFERENCES "fantapresidenti"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
  END IF;
END $$;
