'use strict';

/*
 * Login con pagina dedicata e cookie di sessione firmato (HMAC).
 * Sostituisce la Basic Auth, che le web app installate su iOS gestiscono male.
 * Sessione senza stato lato server: il cookie contiene utente e scadenza, firmati.
 */

const crypto = require('crypto');
const express = require('express');
const config = require('./config');

const COOKIE = 'prenotazioni_sess';

function secret() {
  // senza SESSION_SECRET la chiave deriva dalla password: cambiandola si invalidano le sessioni
  return config.sessionSecret || crypto.createHash('sha256').update(`sess:${config.adminPassword}`).digest('hex');
}

function sign(payload) {
  return crypto.createHmac('sha256', secret()).update(payload).digest('base64url');
}

function safeEqual(a, b) {
  const ha = crypto.createHash('sha256').update(String(a)).digest();
  const hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}

function makeToken(user) {
  const exp = Date.now() + config.sessionDays * 864e5;
  const payload = Buffer.from(JSON.stringify({ u: user, exp })).toString('base64url');
  return `${payload}.${sign(payload)}`;
}

function readToken(token) {
  if (!token || !token.includes('.')) return null;
  const [payload, sig] = token.split('.');
  if (!safeEqual(sig, sign(payload))) return null;
  try {
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString());
    if (!data.exp || data.exp < Date.now()) return null;
    return data;
  } catch {
    return null;
  }
}

function getCookie(req, name) {
  const header = req.get('cookie') || '';
  for (const part of header.split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === name) return decodeURIComponent(v.join('='));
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

// ---- Limite ai tentativi di login (per IP, in memoria) ----------------------
const attempts = new Map();
const WINDOW_MS = 15 * 60 * 1000;
const MAX_FAILS = 10;

function tooMany(ip) {
  const a = attempts.get(ip);
  if (!a) return false;
  if (Date.now() - a.first > WINDOW_MS) {
    attempts.delete(ip);
    return false;
  }
  return a.count >= MAX_FAILS;
}

function recordFail(ip) {
  const a = attempts.get(ip);
  if (!a || Date.now() - a.first > WINDOW_MS) attempts.set(ip, { first: Date.now(), count: 1 });
  else a.count += 1;
}

// ---- Router e middleware ------------------------------------------------------

function router() {
  const r = express.Router();
  r.use(express.urlencoded({ extended: false, limit: '10kb' }));

  r.post('/login', (req, res) => {
    if (!config.adminPassword) return res.status(500).send('Imposta ADMIN_PASSWORD per usare la dashboard.');
    const ip = req.ip;
    if (tooMany(ip)) return res.redirect(303, '/login.html?errore=bloccato');

    const { username = '', password = '' } = req.body || {};
    const ok = safeEqual(username, config.adminUser) && safeEqual(password, config.adminPassword);
    if (!ok) {
      recordFail(ip);
      return res.redirect(303, '/login.html?errore=credenziali');
    }
    attempts.delete(ip);
    setSessionCookie(req, res, makeToken(username), config.sessionDays * 86400);
    res.redirect(303, '/');
  });

  r.post('/logout', (req, res) => {
    setSessionCookie(req, res, '', 0);
    res.redirect(303, '/login.html');
  });

  return r;
}

function requireSession(req, res, next) {
  if (!config.adminPassword) return res.status(500).send('Imposta ADMIN_PASSWORD per usare la dashboard.');
  const session = readToken(getCookie(req, COOKIE));
  if (session) {
    req.user = session.u;
    return next();
  }
  if (req.path.startsWith('/api/')) return res.status(401).json({ error: 'sessione scaduta' });
  res.redirect(303, '/login.html');
}

module.exports = { router, requireSession, makeToken, readToken };
