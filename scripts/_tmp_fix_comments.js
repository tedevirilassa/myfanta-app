const fs = require('fs');

const cp1252High = {
  0x20AC: 0x80, 0x201A: 0x82, 0x0192: 0x83, 0x201E: 0x84, 0x2026: 0x85,
  0x2020: 0x86, 0x2021: 0x87, 0x02C6: 0x88, 0x2030: 0x89, 0x0160: 0x8A,
  0x2039: 0x8B, 0x0152: 0x8C, 0x017D: 0x8E, 0x2018: 0x91, 0x2019: 0x92,
  0x201C: 0x93, 0x201D: 0x94, 0x2022: 0x95, 0x2013: 0x96, 0x2014: 0x97,
  0x02DC: 0x98, 0x2122: 0x99, 0x0161: 0x9A, 0x203A: 0x9B, 0x0153: 0x9C,
  0x017E: 0x9E, 0x0178: 0x9F,
};
function toByte(ch) {
  const c = ch.codePointAt(0);
  if (c <= 0x7F) return c;
  if (c >= 0xA0 && c <= 0xFF) return c;
  if (c in cp1252High) return cp1252High[c];
  return null;
}
function recoverRun(run) {
  if (run.length < 2) return null;
  const bytes = [];
  for (const ch of run) { const b = toByte(ch); if (b === null) return null; bytes.push(b); }
  const d = Buffer.from(bytes).toString('utf8');
  if (d.includes('\uFFFD')) return null;
  return d;
}
function fixContent(s) {
  let out = '', i = 0;
  while (i < s.length) {
    const c = s.charCodeAt(i);
    if (c >= 0x80) {
      let j = i; while (j < s.length && s.charCodeAt(j) >= 0x80) j++;
      const run = s.slice(i, j);
      const fixed = recoverRun(run);
      out += fixed !== null ? fixed : run;
      i = j;
    } else { out += s[i]; i++; }
  }
  return out;
}

const file = 'src/controllers/admin.controller.js';
const original = fs.readFileSync(file, 'utf8');
const fixed = fixContent(original);

const repl = (fixed.match(/\uFFFD/g) || []).length;
console.log('U+FFFD dopo fix:', repl);

// Verifica: i commenti dedup ora corretti
const ok1 = fixed.includes('ha più contratti (proprietà + prestito)');
const ok2 = fixed.includes('verrà inviato UNA volta per giocatore');
console.log('commento 1 pulito (più/proprietà):', ok1);
console.log('commento 2 pulito (verrà):', ok2);
console.log('mojibake residuo Ã¹:', (fixed.match(/Ã¹/g) || []).length);

if (repl === 0 && ok1 && ok2 && process.argv.includes('--apply')) {
  fs.writeFileSync(file, fixed, 'utf8');
  console.log('FILE SCRITTO');
}
