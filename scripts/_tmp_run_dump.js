require('dotenv').config({ quiet: true });
const job = require('../src/jobs/offline-dump.job');
job._run().then(() => { console.log('DONE'); process.exit(0); }).catch(e => { console.error(e); process.exit(1); });