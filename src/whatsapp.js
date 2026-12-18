'use strict';

const crypto = require('crypto');
const express = require('express');
const config = require('./config');
const db = require('./db');
const reservations = require('./reservations');
const reminders = require('./reminders');
const push = require('./push');
const wa = require('./wa-client');
const { parseMessage } = require('./parser');
const { formatIt } = require('./dates');

const log = (...a) => console.log('[whatsapp]', ...a);

// ---- Invio messaggi -------------------------------------------------------

async function sendText(msg) {
  if (!config.wa.reply || !wa.isConfigured()) return;
  try {
    await wa.sendText(msg);
  } catch (e) {
    log('invio fallito', e.message);
  }
}

// ---- Testi di risposta ----------------------------------------------------

function summary(r) {
  const parts = [
    `#${r.id} ${r.name}`,
    `📅 ${formatIt(r.date)} ore ${r.time}`,
    `👥 ${r.party_size} persone`,
    `🍽️ ${r.table_name ? `tavolo ${r.table_name}` : 'tavolo da assegnare'}`,
  ];
  if (r.phone) parts.push(`📞 ${r.phone}`);
  if (r.notes) parts.push(`📝 ${r.notes}`);
  return parts.join('\n');
}

// ---- Elaborazione ----------------------------------------------------------

function isAllowedSender(msg) {
  if (msg.group_id) return config.wa.groupIds.includes(msg.group_id);
  return config.wa.staffNumbers.includes(String(msg.from).replace(/\D/g, ''));
}

async function handleMessage(msg, contactName) {
  // risposte dei clienti ai promemoria: i pulsanti valgono per chiunque,
  // il testo solo se non arriva dallo staff
  if (!msg.group_id && (msg.type === 'button' || !isAllowedSender(msg))) {
    if (await reminders.handleCustomerMessage(msg, contactName)) return;
  }
  if (msg.type !== 'text' || !msg.text?.body) return;

  if (!isAllowedSender(msg)) {
    if (msg.group_id) log(`messaggio da gruppo non configurato: group_id=${msg.group_id} (aggiungilo a WA_GROUP_IDS)`);
    else log(`messaggio 1:1 da numero non abilitato ${msg.from} (aggiungilo a WA_STAFF_NUMBERS)`);
    return;
  }

  const body = msg.text.body;
  const parsed = parseMessage(body, { timeZone: config.timeZone });
  if (!parsed) return; // chiacchiera normale: non viene salvata

  // Idempotenza: Meta può reinviare lo stesso webhook
  const ins = await db.query(
    `INSERT INTO inbox (wa_message_id, group_id, sender, sender_name, body)
     VALUES ($1,$2,$3,$4,$5) ON CONFLICT (wa_message_id) DO NOTHING RETURNING id`,
    [msg.id, msg.group_id || null, msg.from, contactName || null, body],
  );
  if (ins.rowCount === 0) return;
  const inboxId = ins.rows[0].id;

  const reply = (text) => sendText({ groupId: msg.group_id, to: msg.from, body: text });
  const fail = async (error) => {
    await db.query(`UPDATE inbox SET status='errore', error=$2 WHERE id=$1`, [inboxId, error]);
    push.notify('verifica', { note: `Da ${contactName || msg.from}: messaggio non registrato` });
    await reply(`⚠️ Non ho registrato il messaggio di ${contactName || msg.from}:\n- ${error.split('\n').join('\n- ')}\n\nCorreggi e rimanda, oppure verrà gestito dalla dashboard.`);
  };

  if (parsed.errors.length) return fail(parsed.errors.join('\n'));

  try {
    let out;
    let title;
    let event;
    const who = contactName || msg.from;
    if (parsed.command === 'create') {
      out = await reservations.create({
        ...parsed.fields,
        source: 'whatsapp',
        createdBy: who,
        waMessageId: msg.id,
      });
      title = '✅ Prenotazione registrata';
      event = 'nuova';
    } else if (parsed.command === 'update') {
      out = await reservations.update(parsed.id, { ...parsed.fields, updatedBy: who });
      event = reservations.changeEvent(out.previous, out.reservation);
      title = '✏️ Prenotazione modificata';
    } else {
      out = await reservations.cancel(parsed.id, parsed.fields.reason, who);
      event = 'disdetta';
      title = '❌ Prenotazione annullata';
    }
    await db.query(`UPDATE inbox SET status='elaborato', reservation_id=$2 WHERE id=$1`, [inboxId, out.reservation.id]);
    if (event) push.notify(event, { reservation: out.reservation, note: out.warning ? 'tavolo da assegnare' : '' });
    await reply(`${title}\n${summary(out.reservation)}${out.warning ? `\n\n⚠️ ${out.warning}` : ''}`);
  } catch (e) {
    if (e instanceof reservations.ValidationError || e instanceof reservations.NotFoundError) return fail(e.message);
    log('errore interno', e);
    await db.query(`UPDATE inbox SET status='errore', error=$2 WHERE id=$1`, [inboxId, `errore interno: ${e.message}`]);
  }
}

async function handlePayload(payload) {
  if (payload.object !== 'whatsapp_business_account') return;
  for (const entry of payload.entry || []) {
    for (const change of entry.changes || []) {
      const value = change.value || {};
      if (change.field === 'messages') {
        const names = Object.fromEntries((value.contacts || []).map((c) => [c.wa_id, c.profile?.name]));
        for (const msg of value.messages || []) {
          await handleMessage(msg, names[msg.from]).catch((e) => log('errore messaggio', e));
        }
        for (const st of value.statuses || []) {
          await reminders.handleStatus(st).catch((e) => log('errore stato', e));
        }
      } else if (change.field.startsWith('group_')) {
        // group_lifecycle_update contiene group_id e invite_link dopo la creazione del gruppo
        log(`${change.field}:`, JSON.stringify(value));
      }
    }
  }
}

// ---- Router Express --------------------------------------------------------

function verifySignature(req) {
  if (!config.wa.appSecret) return true; // solo per sviluppo locale
  const header = req.get('x-hub-signature-256') || '';
  const expected = 'sha256=' + crypto.createHmac('sha256', config.wa.appSecret).update(req.rawBody || '').digest('hex');
  const a = Buffer.from(header);
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function router() {
  const r = express.Router();

  // Verifica dell'endpoint richiesta da Meta in fase di configurazione
  r.get('/', (req, res) => {
    if (
      req.query['hub.mode'] === 'subscribe' &&
      config.wa.verifyToken &&
      req.query['hub.verify_token'] === config.wa.verifyToken
    ) {
      return res.status(200).send(req.query['hub.challenge']);
    }
    res.sendStatus(403);
  });

  r.post('/', (req, res) => {
    if (!verifySignature(req)) {
      log('firma non valida, richiesta scartata');
      return res.sendStatus(401);
    }
    res.sendStatus(200); // rispondere subito, Meta reinvia se non riceve 200 in tempi brevi
    handlePayload(req.body).catch((e) => log('errore payload', e));
  });

  return r;
}

module.exports = { router, handlePayload };
