'use strict';

// Segreti generati dall'app al primo avvio e condivisi tra le repliche tramite il database.

const db = require('./db');

async function getOrCreate(key, create) {
  const find = async () => (await db.query('SELECT value FROM app_secrets WHERE key = $1', [key])).rows[0]?.value;
  const existing = await find();
  if (existing) return existing;
  await db.query('INSERT INTO app_secrets (key, value) VALUES ($1, $2) ON CONFLICT (key) DO NOTHING', [
    key,
    JSON.stringify(create()),
  ]);
  return find(); // se un'altra replica è arrivata prima vale il suo
}

module.exports = { getOrCreate };
