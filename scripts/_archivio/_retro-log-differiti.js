'use strict';
require('dotenv').config();
const prisma = require('../src/lib/prisma');

// Dati estratti dall'output di errore della prima esecuzione di _attiva-differiti.js
// (i log non erano stati scritti per via del bug adminId:null in log.service)
const LOGS = [
  {
    trattativaId: 2,
    dettaglio: {"tipo_operazione":"attivazione_differita","decorrenza":"07-2026","giocatoreNome":"Petar Ratkov","importo":14,"stipendioNuovo":0.9,"movimenti":[{"sfId":28,"ruolo":"acquirente","crediti":{"prima":275.74,"dopo":260.84},"patrimonio":{"prima":689.54,"dopo":674.64},"stipendi":{"prima":52.69,"dopo":53.59}},{"sfId":27,"ruolo":"venditore","crediti":{"prima":241.1,"dopo":255.45},"patrimonio":{"prima":511.6,"dopo":525.6},"stipendi":{"prima":31.5,"dopo":31.15}}],"rollbackSQL":["UPDATE situazione_finanziaria SET \"crediti\" = 275.74, \"patrimonio\" = 689.54, \"stipendi\" = 52.69 WHERE id = 28;","UPDATE situazione_finanziaria SET \"crediti\" = 241.1, \"patrimonio\" = 511.6, \"stipendi\" = 31.5 WHERE id = 27;"]},
  },
  {
    trattativaId: 5,
    dettaglio: {"tipo_operazione":"attivazione_differita","decorrenza":"07-2026","giocatoreNome":"Jurgen Ekkelenkamp","importo":14,"stipendioNuovo":1,"movimenti":[{"sfId":26,"ruolo":"acquirente","crediti":{"prima":141.38,"dopo":126.38},"patrimonio":{"prima":558.18,"dopo":543.18},"stipendi":{"prima":28.12,"dopo":29.12}},{"sfId":28,"ruolo":"venditore","crediti":{"prima":260.84,"dopo":275.84},"patrimonio":{"prima":674.64,"dopo":688.64},"stipendi":{"prima":53.59,"dopo":52.59}}],"rollbackSQL":["UPDATE situazione_finanziaria SET \"crediti\" = 141.38, \"patrimonio\" = 558.18, \"stipendi\" = 28.12 WHERE id = 26;","UPDATE situazione_finanziaria SET \"crediti\" = 260.84, \"patrimonio\" = 674.64, \"stipendi\" = 53.59 WHERE id = 28;"]},
  },
  {
    trattativaId: 3,
    dettaglio: {"tipo_operazione":"attivazione_differita","decorrenza":"07-2026","giocatoreNome":"Martin Baturina","importo":37,"stipendioNuovo":3,"movimenti":[{"sfId":27,"ruolo":"acquirente","crediti":{"prima":255.45,"dopo":215.45},"patrimonio":{"prima":525.6,"dopo":485.6},"stipendi":{"prima":31.15,"dopo":34.15}},{"sfId":23,"ruolo":"venditore","crediti":{"prima":136.58,"dopo":175.78},"patrimonio":{"prima":466.58,"dopo":503.58},"stipendi":{"prima":29.36,"dopo":27.16}}],"rollbackSQL":["UPDATE situazione_finanziaria SET \"crediti\" = 255.45, \"patrimonio\" = 525.6, \"stipendi\" = 31.15 WHERE id = 27;","UPDATE situazione_finanziaria SET \"crediti\" = 136.58, \"patrimonio\" = 466.58, \"stipendi\" = 29.36 WHERE id = 23;"]},
  },
  {
    trattativaId: 6,
    dettaglio: {"tipo_operazione":"attivazione_differita","decorrenza":"07-2026","giocatoreNome":"Nikola Vlasic","importo":12,"stipendioNuovo":1,"movimenti":[{"sfId":26,"ruolo":"acquirente","crediti":{"prima":126.38,"dopo":113.38},"patrimonio":{"prima":543.18,"dopo":530.18},"stipendi":{"prima":29.12,"dopo":30.12}},{"sfId":24,"ruolo":"venditore","crediti":{"prima":270.08,"dopo":283.08},"patrimonio":{"prima":441.38,"dopo":453.38},"stipendi":{"prima":28.37,"dopo":27.37}}],"rollbackSQL":["UPDATE situazione_finanziaria SET \"crediti\" = 126.38, \"patrimonio\" = 543.18, \"stipendi\" = 29.12 WHERE id = 26;","UPDATE situazione_finanziaria SET \"crediti\" = 270.08, \"patrimonio\" = 441.38, \"stipendi\" = 28.37 WHERE id = 24;"]},
  },
  {
    trattativaId: 8,
    dettaglio: {"tipo_operazione":"attivazione_differita","decorrenza":"07-2026","giocatoreNome":"Neil El Aynaoui","importo":31,"stipendioNuovo":2.3,"movimenti":[{"sfId":28,"ruolo":"acquirente","crediti":{"prima":275.84,"dopo":242.54},"patrimonio":{"prima":688.64,"dopo":655.34},"stipendi":{"prima":52.59,"dopo":54.89}},{"sfId":26,"ruolo":"venditore","crediti":{"prima":113.38,"dopo":145.88},"patrimonio":{"prima":530.18,"dopo":561.18},"stipendi":{"prima":30.12,"dopo":28.62}}],"rollbackSQL":["UPDATE situazione_finanziaria SET \"crediti\" = 275.84, \"patrimonio\" = 688.64, \"stipendi\" = 52.59 WHERE id = 28;","UPDATE situazione_finanziaria SET \"crediti\" = 113.38, \"patrimonio\" = 530.18, \"stipendi\" = 30.12 WHERE id = 26;"]},
  },
  {
    trattativaId: 9,
    dettaglio: {"tipo_operazione":"attivazione_differita","decorrenza":"07-2026","giocatoreNome":"Fisayo DeleBashiru","importo":7.5,"stipendioNuovo":0.6,"movimenti":[{"sfId":27,"ruolo":"acquirente","crediti":{"prima":215.45,"dopo":207.35},"patrimonio":{"prima":485.6,"dopo":477.5},"stipendi":{"prima":34.15,"dopo":34.75}},{"sfId":26,"ruolo":"venditore","crediti":{"prima":145.88,"dopo":154.13},"patrimonio":{"prima":561.18,"dopo":568.68},"stipendi":{"prima":28.62,"dopo":27.87}}],"rollbackSQL":["UPDATE situazione_finanziaria SET \"crediti\" = 215.45, \"patrimonio\" = 485.6, \"stipendi\" = 34.15 WHERE id = 27;","UPDATE situazione_finanziaria SET \"crediti\" = 145.88, \"patrimonio\" = 561.18, \"stipendi\" = 28.62 WHERE id = 26;"]},
  },
  {
    trattativaId: 10,
    dettaglio: {"tipo_operazione":"attivazione_differita","decorrenza":"07-2026","giocatoreNome":"Mateo Pellegrino","importo":9,"stipendioNuovo":1.5,"movimenti":[{"sfId":28,"ruolo":"acquirente","crediti":{"prima":242.54,"dopo":232.04},"patrimonio":{"prima":655.34,"dopo":644.84},"stipendi":{"prima":54.89,"dopo":56.39}},{"sfId":21,"ruolo":"venditore","crediti":{"prima":207.66,"dopo":217.26},"patrimonio":{"prima":401.66,"dopo":410.66},"stipendi":{"prima":25.27,"dopo":24.67}}],"rollbackSQL":["UPDATE situazione_finanziaria SET \"crediti\" = 242.54, \"patrimonio\" = 655.34, \"stipendi\" = 54.89 WHERE id = 28;","UPDATE situazione_finanziaria SET \"crediti\" = 207.66, \"patrimonio\" = 401.66, \"stipendi\" = 25.27 WHERE id = 21;"]},
  },
];

async function main() {
  for (const entry of LOGS) {
    const log = await prisma.log.create({
      data: {
        azione:   'UPDATE',
        entita:   'trattativa_mercato',
        entitaId: entry.trattativaId,
        dettaglio: JSON.stringify(entry.dettaglio),
        adminId: 5, // g.delbuo111@gmail.com — admin di sistema usato per job automatici
      },
    });
    console.log(`Creato log #${log.id} per trattativa #${entry.trattativaId} (${entry.dettaglio.giocatoreNome})`);
  }
}
main().catch(e => console.error(e.message)).finally(() => prisma.$disconnect());
