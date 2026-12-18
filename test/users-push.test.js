'use strict';

// Richiede PostgreSQL: TEST_DATABASE_URL=postgres://... npm test (svuota le tabelle)

const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');

const url = process.env.TEST_DATABASE_URL;
if (url) process.env.DATABASE_URL = url;
Object.assign(process.env, { ADMIN_USER: 'Capo', ADMIN_PASSWORD: 'password-lunga', SESSION_SECRET: '', WA_ACCESS_TOKEN: '' });

const db = require('../src/db');
const auth = require('../src/auth');
const users = require('../src/users');
const push = require('../src/push');
const app = require('../src/server');

const dbTest = (name, fn) => test(name, { skip: !url && 'TEST_DATABASE_URL non impostata' }, fn);
let server;
let base;
let pushed;
let pushResult;

before(async () => {
  if (!url) return;
  await db.migrate();
  await auth.init();
  server = app.listen(0);
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => { server?.close(); await db.pool.end(); });
beforeEach(async () => {
  if (!url) return;
  pushed = [];
  pushResult = async () => ({ statusCode: 201 });
  push.transport.send = async (s, body) => { pushed.push({ endpoint: s.endpoint, ...JSON.parse(body) }); return pushResult(); };
  await db.query('TRUNCATE users, push_subscriptions, inbox, reservations, tables, settings RESTART IDENTITY CASCADE');
  await users.bootstrap();
});

async function login(username, password) {
  const res = await fetch(`${base}/login`, { method: 'POST', redirect: 'manual', body: new URLSearchParams({ username, password }) });
  const cookie = res.headers.get('set-cookie')?.split(';')[0];
  const call = async (method, path, body) => {
    const r = await fetch(`${base}/api${path}`, {
      method, redirect: 'manual', headers: { 'Content-Type': 'application/json', cookie: call.cookie || '' }, body: body && JSON.stringify(body),
    });
    const set = r.headers.get('set-cookie');
    if (set) call.cookie = set.split(';')[0];
    return { status: r.status, body: await r.json().catch(() => null) };
  };
  call.cookie = cookie;
  call.location = res.headers.get('location');
  return call;
}

/** Crea un operatore e completa il cambio della password provvisoria. */
async function operator(admin, username = 'anna') {
  const u = await admin('POST', '/users', { username, name: 'Anna', role: 'operatore', password: 'provvisoria1' });
  assert.equal(u.status, 201);
  const call = await login(username, 'provvisoria1');
  assert.equal((await call('POST', '/me/password', { current: 'provvisoria1', password: 'definitiva-1' })).status, 200);
  call.id = u.body.id;
  return call;
}
const sub = (n) => ({ endpoint: `https://fcm.googleapis.com/fcm/send/${n}`, keys: { p256dh: 'A'.repeat(87), auth: 'B'.repeat(22) } });
const booking = { name: 'Rossi', date: '2030-01-10', time: '20:00', partySize: 2 };
const settle = () => new Promise((r) => setTimeout(r, 150));

dbTest('amministratore iniziale, una sola volta; credenziali errate', async () => {
  await users.bootstrap();
  assert.equal((await users.list()).length, 1);
  const a = await login('CAPO', 'password-lunga');
  assert.equal((await a('GET', '/me')).body.role, 'admin');
  assert.match((await login('capo', 'sbagliata')).location, /credenziali/);
  assert.match((await login('nessuno', 'sbagliata')).location, /credenziali/);
});

dbTest('senza sessione o con cookie falso si resta fuori', async () => {
  const anon = await login('x', 'y');
  assert.equal((await anon('GET', '/reservations')).status, 401);
  anon.cookie = `${auth.COOKIE}=${Buffer.from(JSON.stringify({ id: 1, v: 1, exp: 9e15 })).toString('base64url')}.falsa`;
  assert.equal((await anon('GET', '/me')).status, 401);
});

dbTest('password provvisoria: prima va cambiata', async () => {
  const admin = await login('capo', 'password-lunga');
  await admin('POST', '/users', { username: 'anna', name: 'Anna', role: 'operatore', password: 'provvisoria1' });
  const op = await login('anna', 'provvisoria1');
  assert.equal((await op('GET', '/me')).body.mustChange, true);
  assert.equal((await op('GET', '/reservations')).status, 403);
  assert.equal((await op('POST', '/me/push', { subscription: sub(1) })).status, 403);
  assert.equal((await op('POST', '/me/password', { current: 'provvisoria1', password: 'corta' })).status, 400);
  assert.equal((await op('POST', '/me/password', { current: 'errata', password: 'definitiva-1' })).status, 400);
  assert.equal((await op('POST', '/me/password', { current: 'provvisoria1', password: 'definitiva-1' })).status, 200);
  assert.equal((await op('GET', '/reservations')).status, 200);
});

dbTest('permessi dell\'operatore', async () => {
  const admin = await login('capo', 'password-lunga');
  const op = await operator(admin);
  for (const [m, p, b] of [
    ['GET', '/settings'], ['GET', '/settings/'], ['GET', '/SETTINGS'], ['PUT', '/settings', {}], ['POST', '/settings/test-reminder', {}],
    ['GET', '/users'], ['POST', '/users', {}], ['PATCH', '/users/1', { role: 'operatore' }],
    ['POST', '/tables', { name: 'T1', seats: 2 }], ['POST', '/tables/', { name: 'T1', seats: 2 }], ['PATCH', '/tables/1', {}],
  ]) assert.equal((await op(m, p, b)).status, 403, `${m} ${p}`);
  assert.equal((await op('GET', '/tables')).status, 200);
  const r = await op('POST', '/reservations', booking);
  assert.equal(r.body.reservation.created_by, 'Anna');
  const upd = await admin('PATCH', `/reservations/${r.body.reservation.id}`, { partySize: 3 });
  assert.equal(upd.body.reservation.updated_by, 'Amministratore');
  assert.equal((await op('DELETE', `/reservations/${r.body.reservation.id}`)).status, 204);
  assert.ok(!JSON.stringify((await admin('GET', '/users')).body).includes('scrypt'));
});

dbTest('disattivazione immediata e ultimo amministratore protetto', async () => {
  const admin = await login('capo', 'password-lunga');
  const op = await operator(admin);
  assert.equal((await admin('PATCH', `/users/${op.id}`, { active: false })).status, 200);
  assert.equal((await op('GET', '/me')).status, 401);
  assert.match((await login('anna', 'definitiva-1')).location, /credenziali/);
  assert.equal((await admin('PATCH', '/users/1', { active: false })).status, 400);
  assert.equal((await admin('PATCH', '/users/1', { role: 'operatore' })).status, 400);
  assert.equal((await admin('GET', '/users')).status, 200);
});

dbTest('cambio password scollega gli altri dispositivi', async () => {
  const a = await login('capo', 'password-lunga');
  const b = await login('capo', 'password-lunga');
  await a('POST', '/me/password', { current: 'password-lunga', password: 'nuova-password' });
  assert.equal((await a('GET', '/me')).status, 200);
  assert.equal((await b('GET', '/me')).status, 401);
});

dbTest('blocco dopo 10 tentativi, senza bloccare i colleghi', async () => {
  for (let i = 0; i < 10; i++) await login('vittima', 'no');
  assert.match((await login('vittima', 'no')).location, /bloccato/);
  assert.equal((await login('capo', 'password-lunga')).location, '/');
});

dbTest('notifiche: agli altri, secondo le preferenze, non a chi opera', async () => {
  const admin = await login('capo', 'password-lunga');
  const op = await operator(admin);
  assert.equal((await admin('POST', '/me/push', { subscription: sub('admin') })).status, 201);
  assert.equal((await op('POST', '/me/push', { subscription: sub('anna') })).status, 201);

  const { body } = await op('POST', '/reservations', booking);
  await settle();
  assert.deepEqual(pushed.map((p) => p.endpoint), [sub('admin').endpoint]);
  assert.match(pushed[0].body, /Rossi, 2 pers.*tavolo da assegnare/);
  assert.match(pushed[0].url, /giorno=2030-01-10&id=1/);

  pushed = [];
  await op('PATCH', `/reservations/${body.reservation.id}`, { time: '21:00' });
  await settle();
  assert.equal(pushed.length, 0, 'modifiche spente per impostazione iniziale');
  await admin('PUT', '/me/notify', { notify: ['modifica'] });
  await op('PATCH', `/reservations/${body.reservation.id}`, { notes: 'x' });
  await settle();
  assert.equal(pushed.length, 0, 'le sole note non avvisano');
  await admin('PUT', '/settings', { pushShowNames: false });
  await op('PATCH', `/reservations/${body.reservation.id}`, { time: '20:30' });
  await settle();
  assert.equal(pushed.length, 1);
  assert.ok(!pushed[0].body.includes('Rossi'));
});

dbTest('dispositivi: indirizzi ammessi, passaggio di utente, scaduti rimossi', async () => {
  const admin = await login('capo', 'password-lunga');
  const op = await operator(admin);
  for (const endpoint of ['http://fcm.googleapis.com/x', 'https://127.0.0.1/x', 'https://evilfcm.googleapis.com.example.org/x', 'https://fcm.googleapis.com:8443/x', 'x']) {
    assert.equal((await admin('POST', '/me/push', { subscription: { ...sub(1), endpoint } })).status, 400, endpoint);
  }
  await admin('POST', '/me/push', { subscription: sub('tablet') });
  await op('POST', '/me/push', { subscription: sub('tablet') });
  const { rows } = await db.query('SELECT user_id FROM push_subscriptions');
  assert.deepEqual(rows, [{ user_id: op.id }]);

  pushResult = async () => { throw Object.assign(new Error('gone'), { statusCode: 410 }); };
  await push.notify('nuova', { note: 'x' });
  assert.equal((await db.query('SELECT 1 FROM push_subscriptions')).rowCount, 0);
});
