'use strict';
require('dotenv').config();
const prisma = require('../src/lib/prisma');
prisma.giocatore.findMany({
  where: { nome: { contains: 'Palestra', mode: 'insensitive' } },
  select: { nome: true, squadra: true, active: true, ruolo: true }
}).then(r => console.log(JSON.stringify(r, null, 2))).finally(() => prisma.$disconnect());
