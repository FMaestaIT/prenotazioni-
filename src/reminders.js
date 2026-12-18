'use strict';

/*
 * Promemoria al cliente via WhatsApp con richiesta di conferma.
 *
 * reminder_status: NULL (non inviato) -> in_invio -> inviato -> confermato | disdetto
 *                                             \-> errore
 * Ogni prenotazione viene "prenotata" per l'invio con un UPDATE atomico, quindi
 * non partono doppioni nemmeno con più repliche dell'app.
 */

const config = require('./config');
const db = require('./db');
const settings = require('./settings');
const reservations = require('./reservations');
const push = require('./push');
const wa = require('./wa-client');
const { ValidationError, NotFoundError } = require('./errors');
const { formatIt, timeIn, todayIn, addDays } = require('./dates');

const log = (...a) => console.log('[promemoria]', ...a);

const MAX_ATTEMPTS = 3;
const BATCH = 20;
const PAYLOAD = { confirm: 'promemoria_conferma', decline: 'promemoria_disdici' };

// istante della prenotazione, calcolato nel fuso del ristorante ($1)
const STARTS = `((r.date + r.time::time) AT TIME ZONE $1)`;

/** Numero in formato internazionale senza "+", come richiesto da WhatsApp. Null se non valido. */
function toWhatsAppNumber(phone, countryCode) {
  const raw = String(phone || '').trim();
  let digits = raw.replace(/\D/g, '');
  if (raw.startsWith('+')) {
    // già internazionale
  } else if (digits.startsWith('00')) {
    digits = digits.slice(2);
  } else if (!(digits.startsWith(countryCode) && digits.length > 10)) {
    // in Italia lo zero iniziale dei fissi va mantenuto, altrove di solito si toglie
    digits = countryCode + (countryCode === '39' ? digits : digits.replace(/^0/, ''));
  }
  return digits.length >= 8 && digits.length <= 15 ? digits : null;
}

function fill(template, r, s) {
  const values = {
    nome: r.name,
    ristorante: s.restaurantName,
    data: formatIt(r.date),
    ora: r.time,
    persone: r.party_size,
    numero: r.id,
  };
  return template.replace(/\{(\w+)\}/g, (m, k) => (Object.hasOwn(values, k) ? String(values[k]) : m));
}

// i parametri dei template non possono contenere a capo, tab o spazi ripetuti
const param = (v) => String(v).replace(/\s+/g, ' ').trim() || '-';

function templateMessage(to, r, s) {
  return {
    to,
    name: s.templateName,
    language: s.templateLanguage,
    params: [r.name, s.restaurantName, formatIt(r.date), r.time, r.party_size].map(param),
    payloads: [PAYLOAD.confirm, PAYLOAD.decline],
  };
}

// ---- Invio -----------------------------------------------------------------

async function deliver(r, s) {
  // la condizione su reminder_claim scarta l'esito se nel frattempo la prenotazione è cambiata
  const finish = (set, params) =>
    db.query(`UPDATE reservations r SET ${set} WHERE r.id = $1 AND r.reminder_claim = $2 AND r.reminder_status = 'in_invio'`, [
      r.id,
      r.reminder_claim,
      ...params,
    ]);

  const to = toWhatsAppNumber(r.phone, s.defaultCountryCode);
  if (!to) {
    await finish(`reminder_status = 'errore', reminder_error = $3`, ['numero di telefono non valido']);
    return;
  }
  try {
    const messageId = await wa.sendTemplate(templateMessage(to, r, s));
    await finish(
      `reminder_status = 'inviato', reminder_sent_at = now(), reminder_message_id = $3, reminder_to = $4, reminder_error = NULL`,
      [messageId, to],
    );
  } catch (e) {
    const retry = e.retryable && r.reminder_attempts < MAX_ATTEMPTS;
    log(`prenotazione #${r.id}: ${e.message}${retry ? ' (nuovo tentativo)' : ''}`);
    await finish(`reminder_status = $3, reminder_error = $4`, [retry ? null : 'errore', e.message]);
  }
}

const CLAIM = `reminder_status = 'in_invio', reminder_claim = gen_random_uuid(), reminder_claimed_at = now()`;

/** Invia i promemoria in scadenza. Chiamata ogni minuto. */
async function runDue(now = new Date()) {
  const s = await settings.get();
  if (!s.reminderEnabled || !wa.isConfigured()) return 0;

  // app riavviata a metà invio: non si sa se il messaggio è partito, decide lo staff
  await db.query(
    `UPDATE reservations SET reminder_status = 'errore', reminder_error = 'invio interrotto: esito sconosciuto'
     WHERE reminder_status = 'in_invio' AND reminder_claimed_at < now() - interval '10 minutes'`,
  );

  const local = timeIn(config.timeZone, now);
  if (local < s.reminderWindowStart || local >= s.reminderWindowEnd) return 0;

  const { rows } = await db.query(
    `UPDATE reservations SET ${CLAIM}, reminder_attempts = reminder_attempts + 1
     WHERE id IN (
       SELECT r.id FROM reservations r
       WHERE r.status = 'confermata' AND r.reminder_status IS NULL AND NOT r.reminder_optout
         AND r.phone IS NOT NULL AND r.party_size >= $5
         AND ${STARTS} <= $2::timestamptz + make_interval(hours => $3)
         AND ${STARTS} > $2::timestamptz + make_interval(hours => $4)
         AND ($6 OR r.created_at <= ${STARTS} - make_interval(hours => $3))
       ORDER BY r.date, r.time, r.id LIMIT ${BATCH} FOR UPDATE SKIP LOCKED)
     RETURNING *`,
    [config.timeZone, now, s.reminderLeadHours, s.reminderCutoffHours, s.reminderMinParty, s.reminderLastMinute],
  );
  for (const r of rows) await deliver(r, s);
  return rows.length;
}

/** Invio manuale dalla dashboard: vale anche a promemoria automatici spenti e fuori fascia oraria. */
async function sendNow(id) {
  const s = await settings.get();
  if (!wa.isConfigured()) throw new ValidationError('WhatsApp non è configurato sul server');
  if (!s.restaurantName) throw new ValidationError('indica il nome del ristorante nelle impostazioni');
  const { rows } = await db.query(
    `UPDATE reservations r SET ${CLAIM}, reminder_attempts = ${MAX_ATTEMPTS}
     WHERE r.id = $2 AND r.status = 'confermata' AND r.phone IS NOT NULL AND NOT r.reminder_optout
       AND COALESCE(r.reminder_status, '') NOT IN ('in_invio', 'confermato') AND ${STARTS} > now()
     RETURNING r.*`,
    [config.timeZone, id],
  );
  if (!rows[0]) {
    if (!(await reservations.getById(id))) throw new NotFoundError(`prenotazione #${id} inesistente`);
    throw new ValidationError('promemoria non inviabile: serve una prenotazione futura, confermata, con telefono, non ancora confermata dal cliente e con promemoria non esclusi');
  }
  await deliver(rows[0], s);
  const reservation = await reservations.getById(id);
  if (reservation.reminder_status === 'errore') throw new ValidationError(reservation.reminder_error);
  return reservation;
}

/** Invia il template a un numero di prova, con dati di esempio e senza toccare le prenotazioni. */
async function sendTest(phone) {
  const s = await settings.get();
  const to = toWhatsAppNumber(phone, s.defaultCountryCode);
  if (!to) throw new ValidationError('numero di telefono non valido');
  if (!s.restaurantName) throw new ValidationError('salva prima il nome del ristorante');
  const sample = { name: 'Mario Rossi', date: addDays(todayIn(config.timeZone), 1), time: '20:30', party_size: 4 };
  try {
    await wa.sendTemplate(templateMessage(to, sample, s));
  } catch (e) {
    throw new ValidationError(e.message);
  }
  return { to };
}

// ---- Risposte del cliente --------------------------------------------------

const YES = new Set(['si', 'ok', 'confermo', 'confermato', 'si confermo', 'confermiamo']);
const NO = new Set(['no', 'disdico', 'devo disdire', 'annulla', 'annullare', 'disdetta']);

function readAnswer(text) {
  const v = String(text || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[^a-z\s]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (YES.has(v)) return 'confirm';
  return NO.has(v) ? 'decline' : null;
}

async function safeText(to, body) {
  if (!body) return;
  try {
    await wa.sendText({ to, body });
  } catch (e) {
    log('risposta non inviata:', e.message);
  }
}

async function notifyStaff(r, s, declined) {
  if (s.notifyStaff === 'nessuno' || (s.notifyStaff === 'disdette' && !declined)) return;
  const what = !declined
    ? '✅ Il cliente ha confermato'
    : s.onDecline === 'annulla'
      ? '❌ Il cliente ha disdetto, prenotazione annullata'
      : '⚠️ Il cliente vuole disdire, prenotazione da gestire';
  const body = `${what}\n#${r.id} ${r.name}, ${formatIt(r.date)} ore ${r.time}, ${r.party_size} persone`;
  const targets = config.wa.groupIds.length
    ? config.wa.groupIds.map((groupId) => ({ groupId }))
    : config.wa.staffNumbers.map((to) => ({ to }));
  for (const t of targets) {
    await wa.sendText({ ...t, body }).catch((e) => log('avviso allo staff non inviato:', e.message));
  }
}

async function applyAnswer(r, answer, from) {
  const s = await settings.get();
  if (answer === 'confirm') {
    const { rowCount } = await db.query(
      `UPDATE reservations SET reminder_status = 'confermato', reminder_answered_at = now(), updated_at = now()
       WHERE id = $1 AND reminder_message_id = $2 AND status = 'confermata' AND reminder_status <> 'confermato'`,
      [r.id, r.reminder_message_id],
    );
    if (!rowCount) return; // webhook ripetuto
    push.notify('conferma', { reservation: r });
    await safeText(from, fill(s.confirmReply, r, s));
    return notifyStaff(r, s, false);
  }
  const cancel = s.onDecline === 'annulla';
  const { rowCount } = await db.query(
    `UPDATE reservations SET reminder_status = 'disdetto', reminder_answered_at = now(), updated_at = now(), updated_by = 'cliente',
       status = CASE WHEN $3 THEN 'annullata' ELSE status END,
       cancel_reason = CASE WHEN $3 THEN 'disdetta dal cliente via WhatsApp' ELSE cancel_reason END
     WHERE id = $1 AND reminder_message_id = $2 AND status = 'confermata' AND reminder_status <> 'disdetto'`,
    [r.id, r.reminder_message_id, cancel],
  );
  if (!rowCount) return;
  push.notify('disdetta', { reservation: r, title: cancel ? 'Il cliente ha disdetto' : 'Il cliente vuole disdire' });
  await safeText(from, fill(s.declineReply, r, s));
  return notifyStaff(r, s, true);
}

/**
 * Gestisce un messaggio privato di un cliente. Restituisce false se il
 * messaggio non riguarda un promemoria.
 */
async function handleCustomerMessage(msg, contactName) {
  const from = String(msg.from).replace(/\D/g, '');

  if (msg.type === 'button') {
    const payload = msg.button?.payload;
    const answer = payload === PAYLOAD.confirm ? 'confirm' : payload === PAYLOAD.decline ? 'decline' : null;
    if (!answer) return false;
    const { rows } = await db.query(
      `SELECT r.*, ${STARTS} > now() AS upcoming FROM reservations r WHERE r.reminder_message_id = $2`,
      [config.timeZone, msg.context?.id || ''],
    );
    const r = rows[0];
    // promemoria superato: prenotazione spostata, promemoria reinviato, già passata o di prova
    if (!r || !r.upcoming || r.status !== 'confermata') {
      const repeated = r && r.reminder_status === (answer === 'confirm' ? 'confermato' : 'disdetto');
      if (!repeated) await safeText(from, 'Questo promemoria non è più valido. Per informazioni sulla prenotazione contatta il ristorante.');
      return true;
    }
    await applyAnswer(r, answer, from);
    return true;
  }

  if (msg.type !== 'text' || !msg.text?.body) return false;
  const { rows } = await db.query(
    `SELECT r.* FROM reservations r
     WHERE r.reminder_to = $2 AND r.reminder_message_id IS NOT NULL AND r.status = 'confermata' AND ${STARTS} > now()
     ORDER BY r.date, r.time`,
    [config.timeZone, from],
  );
  if (!rows.length) return false;

  const answer = readAnswer(msg.text.body);
  const waiting = rows.filter((r) => r.reminder_status === 'inviato');
  if (answer && waiting.length === 1) {
    await applyAnswer(waiting[0], answer, from);
    return true;
  }
  // testo libero ("saremo in 5"): lo legge lo staff nella scheda Da verificare
  const { rowCount } = await db.query(
    `INSERT INTO inbox (wa_message_id, sender, sender_name, body, status, error, reservation_id)
     VALUES ($1, $2, $3, $4, 'errore', $5, $6) ON CONFLICT (wa_message_id) DO NOTHING`,
    [
      msg.id,
      from,
      contactName || null,
      msg.text.body,
      `risposta del cliente al promemoria (${rows.map((r) => `#${r.id} ${r.name}, ${formatIt(r.date)} ${r.time}`).join('; ')})`,
      rows[0].id,
    ],
  );
  if (rowCount) push.notify('verifica', { title: 'Risposta di un cliente', note: 'Apri Da verificare per leggerla' });
  return true;
}

/** Esito di consegna comunicato da Meta, es. numero senza WhatsApp. */
async function handleStatus(st) {
  if (st.status !== 'failed') return;
  const e = st.errors?.[0];
  await db.query(
    `UPDATE reservations SET reminder_status = 'errore', reminder_error = $2
     WHERE reminder_message_id = $1 AND reminder_status = 'inviato'`,
    [st.id, `messaggio non consegnato${e ? `: ${e.error_data?.details || e.message || e.title}` : ''}`],
  );
}

let running = false;
function start() {
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      await runDue();
    } catch (e) {
      log('errore', e);
    } finally {
      running = false;
    }
  };
  tick();
  return setInterval(tick, 60000);
}

module.exports = { start, runDue, sendNow, sendTest, handleCustomerMessage, handleStatus, toWhatsAppNumber, readAnswer, fill };
