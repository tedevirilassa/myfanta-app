'use strict';
const { createBrowser, scrapeSquadFromBrowser, SERIE_A_TEAMS } = require('../src/services/transfermarkt.service');

(async () => {
  const browser = await createBrowser();
  try {
    const team = SERIE_A_TEAMS.find(t => t.nome === 'Atalanta');
    console.log('Scraping:', team.nome, team.slug);
    const risultato = await scrapeSquadFromBrowser(browser, team, console.log);
    if (risultato) {
      console.log(`\nOK: ${risultato.length} giocatori trovati`);
      console.log('Primo:', risultato[0]);
    } else {
      console.log('FALLITO: risultato null');
    }
  } catch (err) {
    console.error('ERRORE:', err.message);
  } finally {
    await browser.close();
  }
})();
