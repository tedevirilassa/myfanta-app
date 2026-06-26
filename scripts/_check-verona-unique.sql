-- Hellas Verona only (no Verona counterpart with same name)
SELECT g.id, g.nome, g.squadra
FROM giocatori g
WHERE g.squadra = 'Hellas Verona'
  AND g.active = true
  AND NOT EXISTS (
    SELECT 1 FROM giocatori v
    WHERE v.squadra = 'Verona' AND v.nome = g.nome
  )
ORDER BY g.nome;
