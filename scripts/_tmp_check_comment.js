const fs = require('fs');
const s = fs.readFileSync('src/controllers/admin.controller.js', 'utf8');
const i = s.indexOf('deduplica per giocatore');
console.log('--- intorno al nuovo commento ---');
console.log(JSON.stringify(s.slice(i - 30, i + 90)));
// Conta mojibake nel file
console.log('Ã¨ :', (s.match(/Ã¨/g) || []).length);
console.log('Ã  (a+nbsp):', (s.match(/Ã\u00a0/g) || []).length);
console.log('Ã¹ :', (s.match(/Ã¹/g) || []).length);
