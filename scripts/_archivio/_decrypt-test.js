'use strict';
// Decifra una stringa generata da CryptoJS.AES.encrypt(msg, passphrase)
// Formato: base64("Salted__" + salt[8] + ciphertext)
// Algoritmo: AES-256-CBC, chiave derivata con EVP_BytesToKey(MD5, 1 iterazione)
const crypto = require('crypto');

function decryptCryptoJS(base64Ciphertext, passphrase) {
  const raw    = Buffer.from(base64Ciphertext, 'base64');
  const salt   = raw.slice(8, 16);          // bytes 8-15
  const ct     = raw.slice(16);             // resto = ciphertext

  // EVP_BytesToKey: MD5, 1 iterazione → key(32) + iv(16)
  const pwd    = Buffer.from(passphrase, 'utf8');
  let keyiv    = Buffer.alloc(0);
  let prev     = Buffer.alloc(0);
  while (keyiv.length < 48) {
    prev  = crypto.createHash('md5').update(Buffer.concat([prev, pwd, salt])).digest();
    keyiv = Buffer.concat([keyiv, prev]);
  }
  const key    = keyiv.slice(0, 32);
  const iv     = keyiv.slice(32, 48);

  const decipher = crypto.createDecipheriv('aes-256-cbc', key, iv);
  return Buffer.concat([decipher.update(ct), decipher.final()]).toString('utf8');
}

const encrypted = 'U2FsdGVkX1/Q+zsAkCdRSEwd7Mt++VFCTGFxBsNZxskUY9OBbFxxs88tNnlSLCmwsaJVyT57TGh5w78RhggHAlbaMTW90vMzAtzDQ/+kRMylzhN1Cw1Ali+5fWfEAW1KGVBqBjGiiZOtWvaBtJSynjWeoWvdMmFDhZQyzXwd1pRLls+9TX6Ey82K4g+YkUyLM14SfXmYVHamllLt/sNc1Q==';
const password  = 'pippo';

try {
  const plaintext = decryptCryptoJS(encrypted, password);
  console.log('✅ Decifrato:\n');
  console.log(plaintext);
} catch (err) {
  console.error('❌ Errore (probabilmente password errata):', err.message);
}
