SELECT c.id, g.nome,
  c."prezzoAcquisto", c."importoOperazione", c."valoreGiocatore",
  ROUND(CAST(c."valoreGiocatore" AS numeric) * 0.10, 2) AS stip_atteso,
  ROUND(CAST(c."prezzoAcquisto"  AS numeric) * 0.10, 2) AS stip_se_pagato
FROM contratti c
JOIN giocatori g ON g.id = c."giocatoreId"
WHERE c.id = 684;
