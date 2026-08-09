'use strict';
// Test: crea offerta per Milik da parte di un presidente non Danilo/Luca
// Password AES: pippo
// Importo: 9M
// Bypassa il controllo finestra offerte (test diretto su DB)

require('dotenv').config();
const { Pool } = require('pg');
const crypto = require('crypto');

// Replica CryptoJS.AES.encrypt(plaintext, passphrase) usando Node.js crypto
// Formato: base64("Salted__" + salt[8] + ciphertext)  AES-256-CBC, EVP_BytesToKey MD5
function encryptCryptoJS(plaintext, passphrase) {
  const salt = crypto.randomBytes(8);
  const pwd  = Buffer.from(passphrase, 'utf8');
  let keyiv  = Buffer.alloc(0);
  let prev   = Buffer.alloc(0);
  while (keyiv.length < 48) {
    prev  = crypto.createHash('md5').update(Buffer.concat([prev, pwd, salt])).digest();
    keyiv = Buffer.concat([keyiv, prev]);
  }
  const key    = keyiv.slice(0, 32);
  const iv     = keyiv.slice(32, 48);
  const cipher = crypto.createCipheriv('aes-256-cbc', key, iv);
  const ct     = Buffer.concat([cipher.update(Buffer.from(plaintext, 'utf8')), cipher.final()]);
  return Buffer.concat([Buffer.from('Salted__'), salt, ct]).toString('base64');
}

function decryptCryptoJS(base64Ciphertext, passphrase) {
  const raw    = Buffer.from(base64Ciphertext, 'base64');
  const salt   = raw.slice(8, 16);
  const ct     = raw.slice(16);
  const pwd    = Buffer.from(passphrase, 'utf8');
  let keyiv    = Buffer.alloc(0);
  let prev     = Buffer.alloc(0);
  while (keyiv.length < 48) {
    prev  = crypto.createHash('md5').update(Buffer.concat([prev, pwd, salt])).digest();
    keyiv = Buffer.concat([keyiv, prev]);
  }
  const key      = keyiv.slice(0, 32);
  const iv       = keyiv.slice(32, 48);
  const decipher = crypto.createDecipheriv('aes-256-cbc', key, iv);
  return Buffer.concat([decipher.update(ct), decipher.final()]).toString('utf8');
}

const pool = new Pool({ connectionString: process.env.DATABASE_URL, ssl: false });

async function main() {
  const client = await pool.connect();
  try {
    // 1) Trova un presidente non Danilo né Luca (basato su nickname o email)
    const presRes = await client.query(`
      SELECT fp.id, fp.email, fp.nickname,
             ft.id AS "fantaTeamId", ft.nome AS team_nome
      FROM fantapresidenti fp
      LEFT JOIN fanta_teams ft ON ft."userId" = fp.id
      WHERE fp."isActive" = true
        AND LOWER(COALESCE(fp.nickname, fp.email)) NOT LIKE '%danilo%'
        AND LOWER(COALESCE(fp.nickname, fp.email)) NOT LIKE '%luca%'
        AND ft.id IS NOT NULL
      ORDER BY fp.id
      LIMIT 1
    `);
    if (presRes.rows.length === 0) {
      console.error('Nessun presidente trovato (non Danilo/Luca)');
      process.exit(1);
    }
    const pres = presRes.rows[0];
    console.log('Presidente scelto:', JSON.stringify(pres));

    // 2) Trova Milik (id noto: 82)
    const milikRes = await client.query(`
      SELECT id, nome, squadra FROM giocatori
      WHERE LOWER(nome) LIKE '%milik%'
      LIMIT 5
    `);
    if (milikRes.rows.length === 0) {
      console.error('Milik non trovato nel DB');
      process.exit(1);
    }
    console.log('Giocatori trovati:', milikRes.rows);
    const milik = milikRes.rows[0];
    console.log('Milik selezionato:', JSON.stringify(milik));

    // 3) Controlla se Milik è nominato per un'asta (qualsiasi)
    const nomRes = await client.query(`
      SELECT id, "giocatoreId", "auctionDate"
      FROM nominations
      WHERE "giocatoreId" = $1
      ORDER BY "auctionDate" DESC
      LIMIT 3
    `, [milik.id]);
    console.log('Nomination Milik:', nomRes.rows);

    // 4) Usa l'auctionDate più recente oppure crea una di test
    let auctionDate;
    if (nomRes.rows.length > 0) {
      auctionDate = nomRes.rows[0].auctionDate;
      console.log('AuctionDate usata:', auctionDate);
    } else {
      // Usa il lunedì scorso come data di test
      const d = new Date();
      const day = d.getDay();
      const diff = (day === 0 ? 6 : day - 1); // giorni dall'ultimo lunedì
      d.setDate(d.getDate() - diff);
      auctionDate = new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate(), 12, 0, 0, 0));
      console.log('Nessuna nomination trovata, uso auctionDate di test:', auctionDate);
    }

    // 5) Genera payload AES
    const dt = new Date().toLocaleString('it-IT', {
      day: '2-digit', month: '2-digit', year: 'numeric',
      hour: '2-digit', minute: '2-digit', second: '2-digit'
    });
    const presidente = pres.nickname || pres.email;
    const importo = 9.0;
    const payloadPlain = [
      milik.nome,
      '0.0M',
      importo.toFixed(1) + 'M',
      presidente,
      dt,
      'priorita:—',
    ].join('|');

    const password = 'pippo';
    const encrypted = encryptCryptoJS(payloadPlain, password);
    console.log('\nPayload in chiaro:', payloadPlain);
    console.log('Password AES:     ', password);
    console.log('Payload cifrato:   ', encrypted);

    // 6) Controlla se esiste già un'offerta per questo presidente/asta
    const existRes = await client.query(`
      SELECT id FROM offerte_asta
      WHERE "userId" = $1 AND "auctionDate" = $2
    `, [pres.id, auctionDate]);
    if (existRes.rows.length > 0) {
      console.log('\n⚠️  Il presidente ha già offerte per questa asta. Le elimino prima del test...');
      await client.query(`
        DELETE FROM offerte_asta WHERE "userId" = $1 AND "auctionDate" = $2
      `, [pres.id, auctionDate]);
      console.log('   Offerte precedenti eliminate.');
    }

    // 7) Inserisci l'offerta
    const insertRes = await client.query(`
      INSERT INTO offerte_asta
        ("giocatoreId", "userId", "fantaTeamId", importo, "encryptedPayload", priorita, "auctionDate", revealed, "createdAt")
      VALUES ($1, $2, $3, NULL, $4, NULL, $5, false, NOW())
      RETURNING *
    `, [milik.id, pres.id, pres.fantaTeamId, encrypted, auctionDate]);

    const offerta = insertRes.rows[0];
    console.log('\n✅ Offerta inserita con successo:');
    console.log('  id:             ', offerta.id);
    console.log('  giocatoreId:    ', offerta.giocatoreId, '(' + milik.nome + ')');
    console.log('  userId:         ', offerta.userId, '(' + presidente + ')');
    console.log('  fantaTeamId:    ', offerta.fantaTeamId, '(' + pres.team_nome + ')');
    console.log('  auctionDate:    ', offerta.auctionDate);
    console.log('  encryptedPayload:', offerta.encryptedPayload.substring(0, 60) + '...');

    // 8) Verifica decifratura
    const decPlain = decryptCryptoJS(encrypted, password);
    console.log('\n🔓 Verifica decifratura con password "' + password + '":');
    console.log('  Decifrato:', decPlain);
    console.log(decPlain === payloadPlain ? '  ✅ Corrisponde al payload originale' : '  ❌ NON corrisponde!');

  } catch (err) {
    console.error('❌ Errore:', err.message);
    console.error(err.stack);
    process.exit(1);
  } finally {
    client.release();
    await pool.end();
  }
}

main();
