'use strict';

function list(v) {
  return (v || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

const config = {
  port: parseInt(process.env.PORT || '8080', 10),
  databaseUrl: process.env.DATABASE_URL || 'postgres://prenotazioni:prenotazioni@localhost:5432/prenotazioni',
  databaseSsl: process.env.DATABASE_SSL === 'true',
  timeZone: process.env.TZ_RISTORANTE || 'Europe/Rome',

  // Durata standard di un tavolo occupato, usata per i conflitti
  slotMinutes: parseInt(process.env.SLOT_MINUTES || '120', 10),

  // Accesso alla dashboard
  adminUser: process.env.ADMIN_USER || 'admin',
  adminPassword: process.env.ADMIN_PASSWORD || '',
  // Chiave di firma dei cookie di sessione (consigliata in produzione) e durata in giorni
  sessionSecret: process.env.SESSION_SECRET || '',
  sessionDays: parseInt(process.env.SESSION_DAYS || '30', 10),

  wa: {
    graphVersion: process.env.WA_GRAPH_VERSION || 'v24.0',
    phoneNumberId: process.env.WA_PHONE_NUMBER_ID || '',
    accessToken: process.env.WA_ACCESS_TOKEN || '',
    appSecret: process.env.WA_APP_SECRET || '',
    verifyToken: process.env.WA_VERIFY_TOKEN || '',
    // Gruppi da cui accettare prenotazioni (Groups API)
    groupIds: list(process.env.WA_GROUP_IDS),
    // Numeri dello staff abilitati a scrivere in chat 1:1 col numero Business
    staffNumbers: list(process.env.WA_STAFF_NUMBERS).map((n) => n.replace(/\D/g, '')),
    // Rispondere nel gruppo/chat con conferme ed errori
    reply: process.env.WA_REPLY !== 'false',
  },
};

module.exports = config;
