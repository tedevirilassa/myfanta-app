const fs = require('fs');
const s = fs.readFileSync('src/controllers/admin.controller.js', 'utf8');

// Commento 1 (vicino a waByGiocatore)
const i1 = s.indexOf('waByGiocatore = new Map');
console.log('=== commento 1 (JSON) ===');
console.log(JSON.stringify(s.slice(i1 - 260, i1 + 5)));

// Commento 2 (accumula)
const i2 = s.indexOf('Accumula il messaggio');
console.log('\n=== commento 2 (JSON) ===');
console.log(JSON.stringify(s.slice(i2 - 45, i2 + 90)));

// Commento 3 (flush)
const i3 = s.indexOf('invia un solo messaggio');
console.log('\n=== commento 3 (JSON) ===');
console.log(JSON.stringify(s.slice(i3 - 30, i3 + 60)));
