CREATE TABLE IF NOT EXISTS notifiche_banner (
  id          SERIAL PRIMARY KEY,
  "userId"    INTEGER NOT NULL REFERENCES fantapresidenti(id),
  messaggio   TEXT NOT NULL,
  href        TEXT DEFAULT '/fanta/my-team',
  letta       BOOLEAN NOT NULL DEFAULT false,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS "notifiche_banner_userId_letta_idx" ON notifiche_banner("userId", letta);
