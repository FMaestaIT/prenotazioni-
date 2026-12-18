'use strict';

// Notifiche push ai dispositivi del personale (standard Web Push, senza servizi aggiuntivi).

const webpush = require('web-push');
const db = require('./db');
const secrets = require('./secrets');
const settings = require('./settings');
const { ValidationError } = require('./errors');
const { formatIt } = require('./dates');

const transport = { send: webpush.sendNotification }; // sostituibile nei test
const log = (...a) => console.log('[push]', ...a);

// il server scrive all'indirizzo fornito dal browser: si accettano solo i servizi push noti
const PUSH_HOSTS = /(^|\.)(fcm\.googleapis\.com|push\.services\.mozilla\.com|push\.apple\.com|notify\.windows\.com)$/;
const B64 = /^[A-Za-z0-9_-]{16,200}={0,2}$/;

const vapid = () => secrets.getOrCreate('vapid', () => webpush.generateVAPIDKeys());
const publicKey = async () => (await vapid()).publicKey;

async function subscribe(userId, sub, origin) {
  let url;
  try {
    url = new URL(sub?.endpoint);
  } catch {
    throw new ValidationError('dispositivo non valido');
  }
  if (url.protocol !== 'https:' || url.port || !PUSH_HOSTS.test(url.hostname) || url.href.length > 2000) {
    throw new ValidationError('servizio di notifica non supportato da questa app');
  }
  if (!B64.test(sub.keys?.p256dh || '') || !B64.test(sub.keys?.auth || '')) throw new ValidationError('dispositivo non valido');
  // un dispositivo appartiene all'ultimo utente che lo usa
  await db.query(
    `INSERT INTO push_subscriptions (user_id, endpoint, p256dh, auth, origin) VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (endpoint) DO UPDATE SET user_id = EXCLUDED.user_id, p256dh = EXCLUDED.p256dh,
       auth = EXCLUDED.auth, origin = EXCLUDED.origin`,
    [userId, url.href, sub.keys.p256dh, sub.keys.auth, origin],
  );
}

async function unsubscribe(userId, endpoint) {
  await db.query('DELETE FROM push_subscriptions WHERE user_id = $1 AND endpoint = $2', [userId, String(endpoint || '')]);
}

async function deliver(subs, payload) {
  if (!subs.length) return 0;
  const keys = await vapid();
  const results = await Promise.all(
    subs.map(async (s) => {
      try {
        await transport.send(
          { endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } },
          JSON.stringify(payload),
          { vapidDetails: { subject: s.origin, ...keys }, TTL: 4 * 3600, urgency: 'high', timeout: 10000 },
        );
        return true;
      } catch (e) {
        if (e.statusCode === 404 || e.statusCode === 410) {
          await db.query('DELETE FROM push_subscriptions WHERE id = $1', [s.id]); // app disinstallata o permesso revocato
        } else {
          log(`invio fallito (${e.statusCode || e.message})`);
        }
        return false;
      }
    }),
  );
  return results.filter(Boolean).length;
}

const TITLES = {
  nuova: 'Nuova prenotazione',
  modifica: 'Prenotazione modificata',
  disdetta: 'Prenotazione disdetta',
  conferma: 'Presenza confermata',
  verifica: 'Messaggio da verificare',
};

/**
 * Avvisa il personale. Non solleva mai errori: una notifica persa non deve
 * bloccare una prenotazione. "actorId" è chi ha fatto l'operazione e non viene avvisato.
 */
async function notify(event, { reservation: r, actorId, title, note } = {}) {
  try {
    const { rows } = await db.query(
      `SELECT s.* FROM push_subscriptions s JOIN users u ON u.id = s.user_id
       WHERE u.active AND NOT u.must_change AND $1 = ANY(u.notify) AND u.id <> $2`,
      [event, actorId || 0],
    );
    if (!rows.length) return;
    const { pushShowNames } = await settings.get();
    const body = r
      ? [`${pushShowNames ? r.name : `#${r.id}`}, ${r.party_size} pers.`, `${formatIt(r.date)} ore ${r.time}`, note].filter(Boolean).join(' · ')
      : note || '';
    await deliver(rows, {
      title: title || TITLES[event],
      body,
      tag: r ? `prenotazione-${r.id}` : 'verifica',
      url: r ? `/?giorno=${r.date}&id=${r.id}` : '/?scheda=inbox',
    });
  } catch (e) {
    log('errore', e.message);
  }
}

async function sendTest(userId) {
  const { rows } = await db.query('SELECT * FROM push_subscriptions WHERE user_id = $1', [userId]);
  if (!rows.length) throw new ValidationError('attiva prima le notifiche su un dispositivo');
  const n = await deliver(rows, { title: 'Notifica di prova', body: 'Le notifiche funzionano.', tag: 'prova', url: '/' });
  if (!n) throw new ValidationError('invio non riuscito: disattiva e riattiva le notifiche');
  return n;
}

module.exports = { publicKey, subscribe, unsubscribe, notify, sendTest, transport };
