// Test del comportamento override-aware delle finestre nomination/offerte
const {
  isNominationWindowOpen,
  isOfferWindowOpen,
  getAuctionDayForOffers,
  getNextAstaDay,
  getOffersDeadline,
  getNominationDeadline,
} = require('../src/utils/nomination');

const OVERRIDE = JSON.stringify([
  '2026-08-13','2026-08-17','2026-08-20','2026-08-24','2026-08-31',
  '2026-09-07','2026-09-14','2026-09-21','2026-09-28','2026-10-05',
]);
const ASTA = 4; // fallback giovedì (non usato quando override attivo)
const ORA = 23;

function mk(y, m, d, h) { return new Date(y, m - 1, d, h, 0, 0, 0); }

const cases = [
  // [descrizione, now, attesoOpenNom, attesoOpenOff]
  ['Lun 17/08 20:00 (giorno asta 1, prima della chiusura) — nom aperte, offerte chiuse', mk(2026,8,17,20), true, false],
  ['Lun 17/08 23:30 (asta 1 chiusa, offerte aperte) — nom chiuse, offerte aperte',         mk(2026,8,17,23,30), false, true],
  ['Mar 18/08 10:00 (offerte asta 1 ancora aperte) — nom chiuse, offerte aperte',         mk(2026,8,18,10), false, true],
  ['Mar 18/08 23:30 (offerte asta 1 chiuse) — nom aperte, offerte chiuse',                mk(2026,8,18,23,30), true, false],
  ['Mer 19/08 12:00 (pausa/nom per asta 2) — nom aperte, offerte chiuse',                 mk(2026,8,19,12), true, false],
  ['Gio 20/08 22:00 (giorno asta 2, prima chiusura) — nom aperte, offerte chiuse',        mk(2026,8,20,22), true, false],
  ['Gio 20/08 23:30 (asta 2 chiusa, offerte aperte) — nom chiuse, offerte aperte',        mk(2026,8,20,23,30), false, true],
  ['Ven 21/08 15:00 (offerte asta 2 aperte) — nom chiuse, offerte aperte',                mk(2026,8,21,15), false, true],
  ['Ven 21/08 23:30 (offerte asta 2 chiuse) — nom aperte, offerte chiuse',                mk(2026,8,21,23,30), true, false],
];

console.log('=== FINESTRE (override attivo) ===');
let pass = 0, fail = 0;
for (const [desc, now, expNom, expOff] of cases) {
  const nom = isNominationWindowOpen(now, ASTA, ORA, OVERRIDE);
  const off = isOfferWindowOpen(now, ASTA, ORA, OVERRIDE);
  const ok = nom === expNom && off === expOff;
  if (ok) pass++; else fail++;
  console.log(`${ok ? '✅' : '❌'} ${desc}`);
  if (!ok) {
    console.log(`    -> nom=${nom} (atteso ${expNom}), off=${off} (atteso ${expOff})`);
    if (off) console.log(`       auctionForOffers=${getAuctionDayForOffers(now, ASTA, ORA, OVERRIDE)?.toISOString().slice(0,10)}`);
  }
}
console.log(`\nPassati: ${pass}/${cases.length}`);

// getAuctionDayForOffers nella finestra aperta
console.log('\n=== getAuctionDayForOffers ===');
console.log('Mar 18/08 10:00 ->', getAuctionDayForOffers(mk(2026,8,18,10), ASTA, ORA, OVERRIDE)?.toISOString().slice(0,10), '(atteso 2026-08-17)');
console.log('Ven 21/08 15:00 ->', getAuctionDayForOffers(mk(2026,8,21,15), ASTA, ORA, OVERRIDE)?.toISOString().slice(0,10), '(atteso 2026-08-20)');

// getNextAstaDay
console.log('\n=== getNextAstaDay (prossima asta per nomination) ===');
console.log('Mar 18/08 10:00 ->', getNextAstaDay(mk(2026,8,18,10), ASTA, OVERRIDE)?.toISOString().slice(0,10), '(atteso 2026-08-20)');
console.log('Gio 20/08 10:00 ->', getNextAstaDay(mk(2026,8,20,10), ASTA, OVERRIDE)?.toISOString().slice(0,10), '(atteso 2026-08-20)');
console.log('Ven 21/08 23:30 ->', getNextAstaDay(mk(2026,8,21,23,30), ASTA, OVERRIDE)?.toISOString().slice(0,10), '(atteso 2026-08-24)');

// Comportamento senza override (regressione)
console.log('\n=== SENZA override (ricorrenza settimanale) ===');
console.log('Mar 18/08 10:00 (fallback gio 23) -> nom=', isNominationWindowOpen(mk(2026,8,18,10), ASTA, ORA), 'off=', isOfferWindowOpen(mk(2026,8,18,10), ASTA, ORA));
console.log('Gio 20/08 23:30 -> nom=', isNominationWindowOpen(mk(2026,8,20,23,30), ASTA, ORA), 'off=', isOfferWindowOpen(mk(2026,8,20,23,30), ASTA, ORA));
console.log('Ven 21/08 15:00 -> nom=', isNominationWindowOpen(mk(2026,8,21,15), ASTA, ORA), 'off=', isOfferWindowOpen(mk(2026,8,21,15), ASTA, ORA));

// REGOLA FISSA: il termine OFFERTE è SEMPRE 24h dopo il termine nomination
// (auctionDate+1 alle oraChiusura), indipendente da `now`/catch-up.
console.log('\n=== Deadline offerte (SEMPRE 24h dopo nomination) ===');
const _auction = new Date('2026-08-17T12:00:00.000Z'); // asta lun 17/08
const _dlNom = getNominationDeadline(_auction, ORA);
const _dlOff = getOffersDeadline(_auction, ORA);
console.log('Nominations lun 17/08 23:00 ->', _dlNom.toString());
console.log('Offerte (atteso mar 18/08 23:00) ->', _dlOff.toString());
const _okNom = _dlNom.getDay() === 1 && _dlNom.getHours() === 23; // lun 23:00
const _okOff = _dlOff.getDay() === 2 && _dlOff.getHours() === 23; // mar 23:00
const _diffH = Math.round((_dlOff - _dlNom) / 3600000);
console.log((_okNom && _okOff && _diffH === 24) ? '✅ deadline corrette (24h esatte)' : `❌ deadline errate (diff=${_diffH}h)`);
