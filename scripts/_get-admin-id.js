'use strict';
require('dotenv').config();
const prisma = require('../src/lib/prisma');
prisma.user.findFirst({ where: { role: 'ADMIN' }, select: { id: true, email: true } })
  .then(u => { console.log(JSON.stringify(u)); prisma.$disconnect(); });
