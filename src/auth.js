'use strict';

/*
 * Login con pagina dedicata e cookie di sessione firmato (HMAC).
 * Il cookie contiene solo id utente, versione della sessione e scadenza: profilo e
 * stato si leggono dal database a ogni richiesta, quindi una disattivazione vale subito.
 */

const crypto = require('crypto');
const express = require('express');
const config = require('./config');
const secrets = require('./secrets');
const users = require('./users');

const COOKIE = 'prenotazioni_sess';

let secret = config.sessionSecret;
async function init() {
  secret ||= await secrets.getOrCreate('session', () => crypto.randomBytes(32).toString('hex'));
}

function sign(payload) {
  if (!secret) throw new Error('chiave di sessione non inizializzata');
  return crypto.createHmac('sha256', secret).update(payload).digest('base64url');
}

function safeEqual(a, b) {
  const ha = crypto.createHash('sha256').update(String(a)).digest();
  const hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}

function makeToken(user) {
  const exp = Date.now() + config.sessionDays * 864e5;
  const payload = Buffer.from(JSON.stringify({ id: user.id, v: user.session_version, exp })).toString('base64url');
  return `${payload}.${sign(payload)}`;
}

function readToken(token) {
  if (!token || !token.includes('.')) return null;
  const [payload, sig] = token.split('.');
  if (!safeEqual(sig, sign(payload))) return null;
  try {
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString());
    if (!Number.isInteger(data.id) || !data.exp || data.exp < Date.now()) return null;
    return data;
  } catch {
    return null;
  }
}

function getCookie(req, name) {
  const header = req.get('cookie') || '';
  for (const part of header.split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k !== name) continue;
    try {
      return decodeURIComponent(v.join('='));
    } catch {
      return null;
    }
  }
  return null;
}

function setSessionCookie(req, res, value, maxAgeSec) {
  const attrs = [
    `${COOKIE}=${encodeURIComponent(value)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${maxAgeSec}`,
  ];
  if (req.secure) attrs.push('Secure');
  res.append('Set-Cookie', attrs.join('; '));
}

const startSession = (req, res, user) => setSessionCookie(req, res, makeToken(user), config.sessionDays * 86400);

// ---- Limite ai tentativi (in memoria) ----------------------------------------
// Per utente+IP, così chi sbaglia non blocca i colleghi sulla stessa rete, più un tetto per IP.
const attempts = new Map();
const WINDOW_MS = 15 * 60 * 1000;
const MAX_USER = 10;
const MAX_IP = 50;

/** Conta il tentativo prima della verifica. Restituisce false se il limite è superato. */
function allow(key, max) {
  const now = Date.now();
  if (attempts.size > 10000) {
    for (const [k, a] of attempts) if (now - a.first > WINDOW_MS) attempts.delete(k);
  }
  const a = attempts.get(key);
  if (!a || now - a.first > WINDOW_MS) {
    attempts.set(key, { first: now, count: 1 });
    return true;
  }
  a.count += 1;
  return a.count <= max;
}
const forgive = (key) => attempts.delete(key);

// ---- Router e middleware ------------------------------------------------------

function router() {
  const r = express.Router();
  r.use(express.urlencoded({ extended: false, limit: '10kb' }));

  r.post('/login', async (req, res, next) => {
    try {
      const username = users.cleanUsername(req.body?.username).slice(0, 60);
      const key = `${req.ip}|${username}`;
      if (!allow(`ip|${req.ip}`, MAX_IP) || !allow(key, MAX_USER)) return res.redirect(303, '/login.html?errore=bloccato');

      const user = await users.authenticate(username, req.body?.password ?? '');
      if (!user) return res.redirect(303, '/login.html?errore=credenziali');
      forgive(key);
      forgive(`ip|${req.ip}`);
      startSession(req, res, user);
      res.redirect(303, '/');
    } catch (e) {
      next(e);
    }
  });

  r.post('/logout', (req, res) => {
    setSessionCookie(req, res, '', 0);
    res.redirect(303, '/login.html');
  });

  return r;
}

async function requireSession(req, res, next) {
  try {
    const session = readToken(getCookie(req, COOKIE));
    const user = session && (await users.getById(session.id));
    if (user && user.active && user.session_version === session.v) {
      req.user = user;
      return next();
    }
    if (req.path.startsWith('/api/')) return res.status(401).json({ error: 'sessione scaduta' });
    res.redirect(303, '/login.html');
  } catch (e) {
    next(e);
  }
}

/** Con la password provvisoria si può solo cambiarla. */
function requirePasswordChanged(req, res, next) {
  if (req.user.must_change) return res.status(403).json({ error: 'cambia prima la password provvisoria' });
  next();
}

function requireAdmin(req, res, next) {
  if (req.user.role !== 'admin') return res.status(403).json({ error: 'operazione riservata agli amministratori' });
  next();
}

module.exports = { init, router, requireSession, requirePasswordChanged, requireAdmin, startSession, makeToken, readToken, allow, forgive, COOKIE };
