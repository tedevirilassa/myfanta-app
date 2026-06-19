-- _fix-verona-duplicates.sql
-- Risolve la duplicazione Hellas Verona / Verona.
-- Nome canonico scelto: "Hellas Verona" (nome ufficiale del club).
--
-- Strategia:
--   1. Disattiva i duplicati "Hellas Verona" (IDs bassi, senza contratti)
--      che hanno un equivalente in "Verona" (IDs 700+, alcuni con contratti).
--   2. Disattiva i near-duplicati HV (nome leggermente diverso).
--   3. Corregge il nome dei near-duplicati Verona.
--   4. Rinomina tutti i "Verona" rimasti attivi → "Hellas Verona".

BEGIN;

-- ── 1. Disattiva duplicati esatti Hellas Verona (stesso nome esiste in Verona) ─
UPDATE giocatori
SET    active = false
WHERE  squadra = 'Hellas Verona'
  AND  nome IN (SELECT nome FROM giocatori WHERE squadra = 'Verona');

-- ── 2. Disattiva near-duplicati Hellas Verona (stesso giocatore, nome con spazio diverso) ─
UPDATE giocatori SET active = false
WHERE id IN (
    6,   -- Armel Bella Kotchap  → mantieni id=706 Armel BellaKotchap
    17,  -- Moatasem Al Musrati  → mantieni id=716 Moatasem AlMusrati
    23   -- Jean Daniel Akpa Akpro → mantieni id=723 JeanDaniel Akpa Akpro
);

-- ── 3. Corregge nome dei near-duplicati Verona → forma con spazio corretto ─
UPDATE giocatori SET nome = 'Armel Bella Kotchap'    WHERE id = 706;
UPDATE giocatori SET nome = 'Moatasem Al Musrati'    WHERE id = 716;
UPDATE giocatori SET nome = 'Jean Daniel Akpa Akpro' WHERE id = 723;

-- ── 4. Rinomina tutti i "Verona" attivi → "Hellas Verona" ────────────────────
UPDATE giocatori
SET    squadra = 'Hellas Verona'
WHERE  squadra = 'Verona'
  AND  active = true;

-- ── Verifica finale ──────────────────────────────────────────────────────────
SELECT squadra, COUNT(*) AS n
FROM   giocatori
WHERE  active = true
GROUP  BY squadra
ORDER  BY squadra;

COMMIT;
