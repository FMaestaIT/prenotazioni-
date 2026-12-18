'use strict';

/*
 * Recupero accessi da riga di comando.
 *
 *   node scripts/users.js list
 *   node scripts/users.js reset <utente>    genera una password provvisoria e riattiva l'utente
 */

const crypto = require('crypto');
const db = require('../src/db');
const users = require('../src/users');

async function main() {
  const [cmd, username] = process.argv.slice(2);
  const all = await users.list();
  if (cmd === 'list') {
    for (const u of all) console.log(`${u.username}\t${u.role}\t${u.active ? 'attivo' : 'disattivato'}\t${u.name}`);
  } else if (cmd === 'reset') {
    const u = all.find((x) => x.username === users.cleanUsername(username));
    if (!u) throw new Error('utente inesistente');
    const password = crypto.randomBytes(9).toString('base64url');
    await users.update(u.id, { password, active: true });
    console.log(`Password provvisoria per ${u.username}: ${password}`);
  } else {
    console.log('Uso: node scripts/users.js list | reset <utente>');
  }
}

main()
  .catch((e) => {
    console.error(e.message);
    process.exitCode = 1;
  })
  .finally(() => db.pool.end());
