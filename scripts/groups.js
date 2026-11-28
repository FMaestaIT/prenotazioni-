'use strict';

/*
 * Gestione del gruppo WhatsApp tramite Groups API.
 *
 *   node scripts/groups.js create "Prenotazioni Ristorante"
 *   node scripts/groups.js list
 *
 * Richiede WA_PHONE_NUMBER_ID e WA_ACCESS_TOKEN nell'ambiente.
 * Dopo "create" Meta invia il webhook group_lifecycle_update con group_id e invite_link:
 * lo trovi nei log dell'app. Inserisci il group_id in WA_GROUP_IDS e condividi il link con lo staff.
 */

const version = process.env.WA_GRAPH_VERSION || 'v24.0';
const phoneId = process.env.WA_PHONE_NUMBER_ID;
const token = process.env.WA_ACCESS_TOKEN;

if (!phoneId || !token) {
  console.error('Imposta WA_PHONE_NUMBER_ID e WA_ACCESS_TOKEN');
  process.exit(1);
}

const url = `https://graph.facebook.com/${version}/${phoneId}/groups`;
const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };

async function main() {
  const [cmd, subject] = process.argv.slice(2);
  let res;
  if (cmd === 'create') {
    if (!subject) throw new Error('indica il nome del gruppo');
    res = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        messaging_product: 'whatsapp',
        subject,
        description: 'Prenotazioni telefoniche: usare il formato PRENOTAZIONE / MODIFICA / ANNULLA',
        join_approval_mode: 'approval_required',
      }),
    });
  } else if (cmd === 'list') {
    res = await fetch(`${url}?limit=100`, { headers });
  } else {
    console.log('Uso: node scripts/groups.js create "<nome>" | list');
    return;
  }
  console.log(res.status, JSON.stringify(await res.json(), null, 2));
}

main().catch((e) => {
  console.error(e.message);
  process.exit(1);
});
