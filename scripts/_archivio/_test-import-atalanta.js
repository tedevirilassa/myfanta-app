'use strict';
require('dotenv').config();

const { createBrowser, scrapeSquadFromBrowser, SERIE_A_TEAMS, slugifyRuolo } = require('../src/services/transfermarkt.service');
const prisma = require('../src/lib/prisma');

const EXTRA = {"Ø":"O","ø":"o","Ł":"L","ł":"l","Đ":"D","đ":"d","Æ":"AE","æ":"ae","Œ":"OE","œ":"oe","ı":"i","İ":"I","ß":"ss","Þ":"Th","þ":"th"};
function normName(s) {
  if (!s) return "";
  let out = s.normalize("NFD").replace(/[\u0300-\u036f]/g, "");
  out = out.replace(/[ØøŁłĐđÆæŒœıİßÞþ]/g, (ch) => EXTRA[ch] || ch);
  return out.toLowerCase().replace(/[^a-z0-9]+/g, " ").replace(/\s+/g, " ").trim();
}

async function main() {
  // 1. Scraping
  console.log('--- STEP 1: Scraping Atalanta ---');
  const browser = await createBrowser();
  const team = SERIE_A_TEAMS.find(t => t.nome === 'Atalanta');
  const scraped = await scrapeSquadFromBrowser(browser, team, msg => process.stdout.write(msg + '\n'));
  await browser.close();
  console.log(`Scraped: ${scraped.length} giocatori`);

  // Verifica Pardel
  const pardel = scraped.find(p => p.nome.toLowerCase().includes('pardel'));
  console.log('Pardel in scraped:', pardel ? JSON.stringify(pardel) : 'NON TROVATO');

  // 2. Diff con DB
  console.log('\n--- STEP 2: Diff con DB ---');
  const dbGiocatori = await prisma.giocatore.findMany({
    select: { id: true, nome: true, squadra: true, active: true },
  });
  const dbByNome = new Map(dbGiocatori.map(g => [normName(g.nome), g]));

  let nuovi = 0, update = 0;
  const nuoviList = [];
  for (const p of scraped) {
    const existing = dbByNome.get(normName(p.nome));
    if (existing) {
      update++;
    } else {
      nuovi++;
      nuoviList.push(p.nome);
    }
  }
  console.log(`Update: ${update}, Nuovi: ${nuovi}`);
  console.log('Giocatori nuovi:', nuoviList);

  // 3. Prova import diretto di Pardel (se trovato)
  if (pardel) {
    console.log('\n--- STEP 3: Import diretto Pardel ---');
    const existing = dbByNome.get(normName(pardel.nome));
    if (existing) {
      console.log('Pardel esiste nel DB come:', existing.nome, '(id:', existing.id, ')');
    } else {
      console.log('Pardel NON esiste nel DB — sarebbe "nuovo"');
      try {
        const g = await prisma.giocatore.create({
          data: {
            nome: pardel.nome,
            ruolo: pardel.ruolo || 'C',
            ruoloEsteso: pardel.ruoloEsteso || null,
            squadra: pardel.squadra,
            valore: pardel.valore,
            dataNascita: pardel.dataNascita || null,
            eta: pardel.eta ?? null,
            active: true,
          },
        });
        await prisma.quotazione.create({
          data: { giocatoreId: g.id, valore: pardel.valore, fonte: 'transfermarkt' },
        });
        console.log('Pardel importato con id:', g.id);
      } catch (err) {
        console.error('Errore import Pardel:', err.message);
      }
    }
  }

  await prisma.$disconnect();
}

main().catch(e => { console.error(e); process.exit(1); });
