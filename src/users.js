'use strict';

// Utenti del personale. Profili:
//   admin      tutto, compresi tavoli, utenti e impostazioni
//   operatore  prenotazioni, promemoria e messaggi da verificare

const crypto = require('crypto');
const { promisify } = require('util');
const config = require('./config');
const db = require('./db');
const { NotFoundError, ValidationError } = require('./errors');

const scrypt = promisify(crypto.scrypt);
const ROLES = ['admin', 'operatore'];
const EVENTS = ['nuova', 'modifica', 'disdetta', 'conferma', 'verifica'];
const MIN_PASSWORD = 10;
const COLS = 'id, username, name, role, active, must_change, notify, session_version, last_login_at';

const SCRYPT = { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };

async function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const key = await scrypt(password, salt, 32, SCRYPT);
  return `scrypt$${SCRYPT.N}$${salt.toString('base64url')}$${key.toString('base64url')}`;
}

async function verifyPassword(password, stored) {
  const [, n, salt, key] = stored.split('$');
  const expected = Buffer.from(key, 'base64url');
  const actual = await scrypt(password, Buffer.from(salt, 'base64url'), expected.length, { ...SCRYPT, N: Number(n) });
  return crypto.timingSafeEqual(actual, expected);
}

let dummyHash;

const cleanUsername = (v) => String(v ?? '').trim().toLowerCase();

function checkPassword(password) {
  if (typeof password !== 'string' || password.length < MIN_PASSWORD) {
    throw new ValidationError(`la password deve avere almeno ${MIN_PASSWORD} caratteri`);
  }
  if (password.length > 200) throw new ValidationError('password troppo lunga');
}

async function authenticate(username, password) {
  const { rows } = await db.query(`SELECT ${COLS}, password_hash FROM users WHERE username = $1 AND active`, [cleanUsername(username)]);
  // stesso tempo di risposta anche se l'utente non esiste
  dummyHash ||= await hashPassword(crypto.randomUUID());
  const ok = await verifyPassword(String(password).slice(0, 200), rows[0]?.password_hash || dummyHash);
  if (!ok || !rows[0]) return null;
  await db.query('UPDATE users SET last_login_at = now() WHERE id = $1', [rows[0].id]);
  return rows[0];
}

async function getById(id) {
  const { rows } = await db.query(`SELECT ${COLS} FROM users WHERE id = $1`, [id]);
  return rows[0] || null;
}

async function list() {
  const { rows } = await db.query(
    `SELECT id, username, name, role, active, must_change, last_login_at FROM users ORDER BY active DESC, lower(name)`,
  );
  return rows;
}

function checkFields({ name, role, active }) {
  if (name !== undefined && (typeof name !== 'string' || !name.trim() || name.trim().length > 60)) {
    throw new ValidationError('nome obbligatorio (massimo 60 caratteri)');
  }
  if (role !== undefined && !ROLES.includes(role)) throw new ValidationError('profilo non valido');
  if (active !== undefined && typeof active !== 'boolean') throw new ValidationError('stato non valido');
}

/** La password iniziale è provvisoria: l'utente la cambia al primo accesso. */
async function create({ username, name, role, password }) {
  const u = cleanUsername(username);
  if (!/^[a-z0-9][a-z0-9._@-]{1,59}$/.test(u)) {
    throw new ValidationError('nome utente non valido: almeno 2 caratteri tra lettere, numeri, punto, trattino, _ e @');
  }
  checkFields({ name: name ?? '', role: role ?? '' });
  checkPassword(password);
  const { rowCount, rows } = await db.query(
    `INSERT INTO users (username, name, role, password_hash, must_change) VALUES ($1, $2, $3, $4, TRUE)
     ON CONFLICT (username) DO NOTHING RETURNING ${COLS}`,
    [u, name.trim(), role, await hashPassword(password)],
  );
  if (!rowCount) throw new ValidationError(`il nome utente "${u}" esiste già`);
  return rows[0];
}

async function update(id, { name, role, active, password }) {
  checkFields({ name, role, active });
  if (password !== undefined) checkPassword(password);
  const hash = password !== undefined ? await hashPassword(password) : null;

  const client = await db.pool.connect();
  try {
    await client.query('BEGIN');
    // due amministratori che si disattivano a vicenda non devono lasciare l'app senza accesso
    await client.query('SELECT pg_advisory_xact_lock(43)');
    const { rows } = await client.query(
      `UPDATE users SET name = COALESCE($2, name), role = COALESCE($3, role), active = COALESCE($4, active),
         password_hash = COALESCE($5, password_hash), must_change = must_change OR $5::text IS NOT NULL,
         session_version = session_version + CASE WHEN $5::text IS NOT NULL OR $4 = FALSE THEN 1 ELSE 0 END
       WHERE id = $1 RETURNING ${COLS}`,
      [id, name?.trim() ?? null, role ?? null, active ?? null, hash],
    );
    if (!rows[0]) throw new NotFoundError('utente inesistente');
    const { rows: admins } = await client.query(`SELECT 1 FROM users WHERE role = 'admin' AND active LIMIT 1`);
    if (!admins.length) throw new ValidationError('deve restare almeno un amministratore attivo');
    if (hash || active === false) await client.query('DELETE FROM push_subscriptions WHERE user_id = $1', [id]);
    await client.query('COMMIT');
    return rows[0];
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    client.release();
  }
}

/** Cambio della propria password: chiude le sessioni aperte sugli altri dispositivi. */
async function changeOwnPassword(id, current, next) {
  const { rows } = await db.query('SELECT password_hash FROM users WHERE id = $1', [id]);
  if (!rows[0] || !(await verifyPassword(String(current ?? '').slice(0, 200), rows[0].password_hash))) {
    throw new ValidationError('la password attuale non è corretta');
  }
  checkPassword(next);
  if (next === current) throw new ValidationError('la nuova password deve essere diversa da quella attuale');
  const res = await db.query(
    `UPDATE users SET password_hash = $2, must_change = FALSE, session_version = session_version + 1
     WHERE id = $1 RETURNING ${COLS}`,
    [id, await hashPassword(next)],
  );
  return res.rows[0];
}

async function setNotify(id, notify) {
  if (!Array.isArray(notify) || notify.some((e) => !EVENTS.includes(e))) throw new ValidationError('notifiche non valide');
  await db.query('UPDATE users SET notify = $2 WHERE id = $1', [id, [...new Set(notify)]]);
}

/** Primo avvio: crea l'amministratore da ADMIN_USER / ADMIN_PASSWORD. Poi le variabili non servono più. */
async function bootstrap() {
  const { rows } = await db.query('SELECT 1 FROM users LIMIT 1');
  if (rows.length) return;
  if (!config.adminPassword) {
    console.warn('Nessun utente: imposta ADMIN_PASSWORD e riavvia per creare il primo amministratore.');
    return;
  }
  const u = cleanUsername(config.adminUser);
  await db.query(
    `INSERT INTO users (username, name, role, password_hash, must_change) VALUES ($1, $2, 'admin', $3, $4)
     ON CONFLICT (username) DO NOTHING`,
    [u, 'Amministratore', await hashPassword(config.adminPassword), config.adminPassword.length < MIN_PASSWORD],
  );
  console.log(`creato l'amministratore iniziale "${u}"`);
}

module.exports = { authenticate, getById, list, create, update, changeOwnPassword, setNotify, bootstrap, cleanUsername, EVENTS };
