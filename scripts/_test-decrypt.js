'use strict';
// Test decifratura del payload di userId=11 con varie password
const CryptoJS = require('crypto-js');

const payload = 'U2FsdGVkX18iFFJ+1gmYnScmdR1An5tC2i7ofbNTEERPshoE7hIRQRAIxpnVgcTgt1puI1LxngI7si1S2uA4FZPFI+3lrGWgETCuD3xHVy6+DQLLlzfIVBzN4pZOmQCuvSJ1k5v3XPVBzS+cSHfuJTSwrF3FoU6YrLs3vHf5tQV3d9+xdpAF/p+JIHolJUq';

const passwords = ['pippo', 'Pippo', 'PIPPO', 'pippo ', ' pippo', 'test', '1234', 'password'];

passwords.forEach(pw => {
  try {
    const bytes = CryptoJS.AES.decrypt(payload, pw);
    const plain = bytes.toString(CryptoJS.enc.Utf8);
    if (plain && plain.trim()) {
      console.log(`✅ Password: "${pw}" → "${plain.substring(0, 120)}"`);
    } else {
      console.log(`❌ Password: "${pw}" → vuoto`);
    }
  } catch (e) {
    console.log(`❌ Password: "${pw}" → ${e.message}`);
  }
});
