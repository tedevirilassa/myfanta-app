-- Aggiorna sfPre nel log #4042 con il valore reale (dopo step 2B)
-- sfPre reale: crediti=189.84 (anchored da ultimo mov step 2B #159)
--              patrimonio=603.64 (665.07 - 61.43, step 2B riduce patrimonio come crediti)
--              stipendi=52.46 (step 2B non tocca stipendi)
UPDATE log_azioni
SET dettaglio = jsonb_set(
  dettaglio::jsonb,
  '{sfPre}',
  '{"crediti": "189.84", "patrimonio": "603.64", "stipendi": "52.46"}'::jsonb
)
WHERE id = 4042;

-- Verifica: delta crediti ora = 251.27 - 189.84 = +61.43 (gap sparirà)
SELECT id,
  (dettaglio::json->'sfPre'->>'crediti')::numeric AS pre_crediti,
  (dettaglio::json->'sfPost'->>'crediti')::numeric AS post_crediti,
  (dettaglio::json->'sfPost'->>'crediti')::numeric
    - (dettaglio::json->'sfPre'->>'crediti')::numeric AS delta
FROM log_azioni WHERE id = 4042;

