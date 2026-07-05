'use strict';
require('dotenv').config();
const { attivaTrattativeDifferite } = require('../src/controllers/mercato.controller');

async function main() {
  console.log('Avvio attivazione trasferimenti differiti...\n');
  const risultati = await attivaTrattativeDifferite();
  console.log(`\nRisultato:`);
  console.log(`  Attivati: ${risultati.attivati}`);
  if (risultati.errori.length > 0) {
    console.log(`  Errori (${risultati.errori.length}):`);
    for (const e of risultati.errori) {
      console.log(`    #${e.trattativaId} ${e.giocatore}: ${e.errore}`);
    }
  } else {
    console.log('  Nessun errore.');
  }
}
main().catch(e => console.error(e.message)).finally(() => process.exit(0));
