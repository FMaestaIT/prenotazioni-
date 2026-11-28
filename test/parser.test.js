'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { parseMessage } = require('../src/parser');

// sabato 28 novembre 2026, ore 10 a Roma
const ctx = { timeZone: 'Europe/Rome', now: new Date('2026-11-28T09:00:00Z') };

test('messaggio normale ignorato', () => {
  assert.equal(parseMessage('ciao a tutti, stasera siamo pieni?', ctx), null);
  assert.equal(parseMessage('', ctx), null);
});

test('prenotazione completa', () => {
  const r = parseMessage(
    'PRENOTAZIONE\nNome: Rossi\nData: 29/11\nOra: 20.30\nPersone: 4\nTel: 333 123 4567\nNote: seggiolone',
    ctx,
  );
  assert.deepEqual(r.errors, []);
  assert.equal(r.command, 'create');
  assert.deepEqual(r.fields, {
    name: 'Rossi',
    date: '2026-11-29',
    time: '20:30',
    partySize: 4,
    phone: '3331234567',
    notes: 'seggiolone',
  });
});

test('formattazione WhatsApp, alias e date relative', () => {
  const r = parseMessage('*Pren*\n*Nome*: Bianchi\nGiorno: domani\nOrario: 13\nCoperti: 2 persone', ctx);
  assert.deepEqual(r.errors, []);
  assert.equal(r.fields.date, '2026-11-29');
  assert.equal(r.fields.time, '13:00');
  assert.equal(r.fields.partySize, 2);
});

test('giorno della settimana (oggi incluso)', () => {
  assert.equal(parseMessage('PREN\nNome: A\nData: sabato\nOra: 20\nPersone: 2', ctx).fields.date, '2026-11-28');
  assert.equal(parseMessage('PREN\nNome: A\nData: venerdì\nOra: 20\nPersone: 2', ctx).fields.date, '2026-12-04');
});

test('data senza anno già passata = anno prossimo', () => {
  assert.equal(parseMessage('PREN\nNome: A\nData: 10/01\nOra: 20\nPersone: 2', ctx).fields.date, '2027-01-10');
});

test('errori: campi mancanti e valori non validi', () => {
  const r = parseMessage('PRENOTAZIONE\nNome: Rossi\nData: 31/02\nOra: 25:00', ctx);
  assert.equal(r.command, 'create');
  assert.ok(r.errors.some((e) => e.includes('inesistente')));
  assert.ok(r.errors.some((e) => e.includes('ora non valida')));
  assert.ok(r.errors.some((e) => e.includes('Persone')));
  assert.ok(!r.errors.some((e) => e.includes('"Data"')), 'non deve dire che Data manca');
});

test('data nel passato', () => {
  const r = parseMessage('PREN\nNome: A\nData: 01/11/2026\nOra: 20\nPersone: 2', ctx);
  assert.ok(r.errors[0].includes('passato'));
});

test('modifica', () => {
  const r = parseMessage('MODIFICA 12\nOra: 21:00\nPersone: 6', ctx);
  assert.equal(r.command, 'update');
  assert.equal(r.id, 12);
  assert.deepEqual(r.fields, { time: '21:00', partySize: 6 });
  assert.ok(parseMessage('MODIFICA\nOra: 21', ctx).errors.length > 0);
  assert.ok(parseMessage('MODIFICA 12', ctx).errors[0].includes('nessun campo'));
});

test('annulla con motivo', () => {
  const r = parseMessage('ANNULLA #7 ha chiamato, malato', ctx);
  assert.equal(r.command, 'cancel');
  assert.equal(r.id, 7);
  assert.equal(r.fields.reason, 'ha chiamato, malato');
});

test('campo sconosciuto e riga libera', () => {
  const r = parseMessage('PREN\nNome: A\nData: oggi\nOra: 20\nPersone: 2\nAllergie: noci\nvengono col cane', ctx);
  assert.equal(r.errors.length, 2);
});
