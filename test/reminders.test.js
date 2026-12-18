'use strict';

// Richiede PostgreSQL: TEST_DATABASE_URL=postgres://... npm test
// Attenzione: svuota le tabelle del database indicato.

const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');

const url = process.env.TEST_DATABASE_URL;
if (url) process.env.DATABASE_URL = url;
Object.assign(process.env, {
  WA_ACCESS_TOKEN: 't', WA_PHONE_NUMBER_ID: '1', WA_STAFF_NUMBERS: '390000000001', WA_GROUP_IDS: '', TZ_RISTORANTE: 'Europe/Rome', WA_REPLY: 'true',
});

const db = require('../src/db');
const settings = require('../src/settings');
const reservations = require('../src/reservations');
const reminders = require('../src/reminders');
const { handlePayload } = require('../src/whatsapp');
const { addDays, todayIn } = require('../src/dates');
const { parseMessage } = require('../src/parser');

test('numeri in formato WhatsApp', () => {
  const n = reminders.toWhatsAppNumber;
  assert.equal(n('3331234567', '39'), '393331234567');
  assert.equal(n('3931234567', '39'), '393931234567'); // mobile che inizia per 393
  assert.equal(n('+44 7700 900123', '39'), '447700900123');
  assert.equal(n('0039 333 1234567', '39'), '393331234567');
  assert.equal(n('393331234567', '39'), '393331234567');
  assert.equal(n('0612345678', '39'), '390612345678');
  assert.equal(n('123', '39'), null);
});

test('risposte testuali', () => {
  assert.equal(reminders.readAnswer('Sì!'), 'confirm');
  assert.equal(reminders.readAnswer('Confermo 👍'), 'confirm');
  assert.equal(reminders.readAnswer('No'), 'decline');
  assert.equal(reminders.readAnswer('no problem, ci siamo'), null);
});

test('campo Promemoria nel messaggio dello staff', () => {
  assert.equal(parseMessage('MODIFICA 3\nPromemoria: no').fields.reminder, false);
  assert.equal(parseMessage('MODIFICA 3\nPromemoria: Sì').fields.reminder, true);
  assert.equal(parseMessage('MODIFICA 3\nPromemoria: boh').errors.length, 1);
});

const dbTest = (name, fn) => test(name, { skip: !url && 'TEST_DATABASE_URL non impostata' }, fn);
const realFetch = global.fetch;
const TOMORROW = addDays(todayIn('Europe/Rome'), 1);
const DAY = addDays(TOMORROW, 1);
// "adesso" simulato: mezzogiorno UTC del giorno prima, 13 o 14 a Roma
const NOW = new Date(`${TOMORROW}T12:00:00Z`);
let sent;
let respond;

before(async () => { if (url) await db.migrate(); });
after(async () => { global.fetch = realFetch; await db.pool.end(); });
beforeEach(async () => {
  if (!url) return;
  sent = [];
  respond = () => ({ ok: true, status: 200, json: async () => ({ messages: [{ id: `wamid.${sent.length}` }] }) });
  global.fetch = async (_u, o) => { sent.push(JSON.parse(o.body)); return respond(); };
  await db.query('TRUNCATE inbox, reservations, tables, settings RESTART IDENTITY CASCADE');
  await settings.save({ reminderEnabled: true, restaurantName: 'Da Test' });
});

async function book(over = {}) {
  const { reservation } = await reservations.create({ name: 'Rossi', phone: '3331234567', date: DAY, time: '12:00', partySize: 4, ...over });
  await db.query(`UPDATE reservations SET created_at = now() - interval '9 days' WHERE id = $1`, [reservation.id]);
  return reservation.id;
}
const get = (id) => reservations.getById(id);
let n = 0;
const hook = (msg) => handlePayload({
  object: 'whatsapp_business_account',
  entry: [{ changes: [{ field: 'messages', value: { messages: [{ from: '393331234567', id: `in.${++n}`, ...msg }] } }] }],
});
const tap = (payload, id = 'wamid.1') => hook({ type: 'button', button: { payload, text: 'x' }, context: { id } });

dbTest('invia una sola volta, anche con esecuzioni concorrenti', async () => {
  const id = await book();
  await Promise.all([reminders.runDue(NOW), reminders.runDue(NOW), reminders.runDue(NOW)]);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].to, '393331234567');
  assert.equal(sent[0].template.name, 'promemoria_prenotazione');
  const p = sent[0].template.components[0].parameters.map((x) => x.text);
  assert.deepEqual([p[0], p[1], p[3], p[4]], ['Rossi', 'Da Test', '12:00', '4']);
  assert.equal((await get(id)).reminder_status, 'inviato');
});

dbTest('rispetta anticipo, limite, fascia, esclusioni e interruttore', async () => {
  await book({ date: addDays(DAY, 3) }); // troppo presto
  await book({ phone: null });
  await book({ reminder: false });
  await reservations.cancel(await book());
  const late = await book({ name: 'Tardi' });
  await db.query('UPDATE reservations SET created_at = $2 WHERE id = $1', [late, NOW]);
  assert.equal(await reminders.runDue(NOW), 0, 'ultimo momento escluso');

  await settings.save({ reminderLastMinute: true, reminderMinParty: 5 });
  assert.equal(await reminders.runDue(NOW), 0, 'gruppo troppo piccolo');
  await settings.save({ reminderMinParty: 1, reminderWindowStart: '18:00' });
  assert.equal(await reminders.runDue(NOW), 0, 'fuori fascia');
  await settings.save({ reminderWindowStart: '10:00', reminderCutoffHours: 23 });
  assert.equal(await reminders.runDue(NOW), 0, 'oltre il limite minimo');
  await settings.save({ reminderCutoffHours: 2, reminderEnabled: false });
  assert.equal(await reminders.runDue(NOW), 0, 'spento');
  await settings.save({ reminderEnabled: true });
  assert.equal(await reminders.runDue(NOW), 1);
});

dbTest('conferma con pulsante, webhook ripetuto ignorato', async () => {
  const id = await book();
  await reminders.runDue(NOW);
  await tap('promemoria_conferma');
  await tap('promemoria_conferma');
  assert.equal((await get(id)).reminder_status, 'confermato');
  assert.equal(sent.length, 2); // promemoria + un solo ringraziamento
  assert.match(sent[1].text.body, /Grazie Rossi/);
});

dbTest('disdetta: annulla e avvisa lo staff', async () => {
  const id = await book();
  await reminders.runDue(NOW);
  await tap('promemoria_disdici');
  const r = await get(id);
  assert.equal(r.status, 'annullata');
  assert.match(r.cancel_reason, /dal cliente/);
  assert.equal(sent[2].to, '390000000001');
});

dbTest('disdetta in modalità segnala', async () => {
  await settings.save({ onDecline: 'segnala', notifyStaff: 'nessuno', declineReply: '' });
  const id = await book();
  await reminders.runDue(NOW);
  await tap('promemoria_disdici');
  const r = await get(id);
  assert.deepEqual([r.status, r.reminder_status, sent.length], ['confermata', 'disdetto', 1]);
});

dbTest('spostando la prenotazione i vecchi pulsanti non valgono e il promemoria riparte', async () => {
  const id = await book();
  await reminders.runDue(NOW);
  await reservations.update(id, { time: '12:30' });
  await tap('promemoria_disdici');
  assert.equal((await get(id)).status, 'confermata');
  assert.match(sent[1].text.body, /non è più valido/);
  assert.equal(await reminders.runDue(new Date(NOW.getTime() + 36e5)), 1);
});

dbTest('testo: sì conferma, testo libero va in Da verificare, estranei ignorati', async () => {
  const id = await book();
  await reminders.runDue(NOW);
  await hook({ type: 'text', text: { body: 'saremo in 5' } });
  await hook({ from: '391111111111', type: 'text', text: { body: 'ciao' } });
  const { rows } = await db.query('SELECT * FROM inbox');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].status, 'errore');
  await hook({ type: 'text', text: { body: 'Sì' } });
  assert.equal((await get(id)).reminder_status, 'confermato');
});

dbTest('errori: definitivi subito, temporanei dopo 3 tentativi, mancata consegna', async () => {
  const id = await book();
  respond = () => ({ ok: false, status: 500, json: async () => null });
  for (let i = 0; i < 5; i++) await reminders.runDue(NOW);
  assert.equal(sent.length, 3);
  assert.equal((await get(id)).reminder_status, 'errore');

  const id2 = await book({ name: 'Bianchi' });
  respond = () => ({ ok: false, status: 400, json: async () => ({ error: { message: 'template inesistente' } }) });
  await reminders.runDue(NOW);
  await reminders.runDue(NOW);
  assert.equal(sent.length, 4);
  assert.match((await get(id2)).reminder_error, /template inesistente/);

  respond = () => ({ ok: true, status: 200, json: async () => ({ messages: [{ id: 'wamid.x' }] }) });
  assert.equal((await reminders.sendNow(id2)).reminder_status, 'inviato');
  await reminders.handleStatus({ id: 'wamid.x', status: 'failed', errors: [{ title: 'non raggiungibile' }] });
  assert.match((await get(id2)).reminder_error, /non consegnato/);
});

dbTest('validazione delle impostazioni', async () => {
  await assert.rejects(settings.save({ reminderLeadHours: 2, reminderCutoffHours: 2 }), /inferiore/);
  await assert.rejects(settings.save({ restaurantName: '' }), /nome del ristorante/);
  await assert.rejects(settings.save({ boh: 1 }), /sconosciuta/);
  await assert.rejects(settings.save({ reminderLeadHours: 'x' }), /numero intero/);
  assert.equal((await settings.get()).reminderLeadHours, 24);
});
