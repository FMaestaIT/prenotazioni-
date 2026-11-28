'use strict';

const path = require('path');
const crypto = require('crypto');
const express = require('express');
const config = require('./config');
const db = require('./db');
const reservations = require('./reservations');
const whatsapp = require('./whatsapp');
const { todayIn } = require('./dates');

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', true);

// conserva il body grezzo per verificare la firma del webhook
app.use(express.json({ limit: '1mb', verify: (req, _res, buf) => { req.rawBody = buf; } }));

app.get('/healthz', async (_req, res) => {
  try {
    await db.query('SELECT 1');
    res.json({ ok: true });
  } catch {
    res.status(503).json({ ok: false });
  }
});

app.use('/webhook', whatsapp.router());

// File della PWA (manifest, icone, service worker): il browser li scarica senza
// credenziali durante l'installazione, e non contengono dati.
const PUBLIC_DIR = path.join(__dirname, '..', 'public');
const pwaStatic = express.static(PUBLIC_DIR);
app.use((req, res, next) => {
  if (/^\/(manifest\.webmanifest|sw\.js|icons\/[\w.-]+\.png)$/.test(req.path)) {
    if (req.path === '/sw.js') res.set('Cache-Control', 'no-cache');
    return pwaStatic(req, res, next);
  }
  next();
});

// ---- Autenticazione dashboard (Basic Auth) ---------------------------------

function safeEqual(a, b) {
  const ha = crypto.createHash('sha256').update(a).digest();
  const hb = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(ha, hb);
}

app.use((req, res, next) => {
  if (!config.adminPassword) {
    return res.status(500).send('Imposta ADMIN_PASSWORD per usare la dashboard.');
  }
  const [scheme, encoded] = (req.get('authorization') || '').split(' ');
  if (scheme === 'Basic' && encoded) {
    const [user, ...pw] = Buffer.from(encoded, 'base64').toString().split(':');
    if (safeEqual(user, config.adminUser) && safeEqual(pw.join(':'), config.adminPassword)) {
      req.user = user;
      return next();
    }
  }
  res.set('WWW-Authenticate', 'Basic realm="Prenotazioni", charset="UTF-8"').sendStatus(401);
});

app.use(express.static(PUBLIC_DIR));

// ---- API -------------------------------------------------------------------

const api = express.Router();
const wrap = (fn) => (req, res, next) => fn(req, res).catch(next);

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

function reservationInput(body, partial) {
  const out = {};
  const errors = [];
  const req = (k) => !partial && (body[k] === undefined || body[k] === '');

  if (body.name !== undefined) out.name = String(body.name).trim();
  if (req('name') || out.name === '') errors.push('nome obbligatorio');

  if (body.date !== undefined) {
    if (!DATE_RE.test(body.date)) errors.push('data non valida');
    else out.date = body.date;
  } else if (!partial) errors.push('data obbligatoria');

  if (body.time !== undefined) {
    if (!TIME_RE.test(body.time)) errors.push('ora non valida');
    else out.time = body.time;
  } else if (!partial) errors.push('ora obbligatoria');

  if (body.partySize !== undefined) {
    const n = Number(body.partySize);
    if (!Number.isInteger(n) || n < 1) errors.push('numero di persone non valido');
    else out.partySize = n;
  } else if (!partial) errors.push('numero di persone obbligatorio');

  if (body.phone !== undefined) out.phone = String(body.phone).trim() || null;
  if (body.notes !== undefined) out.notes = String(body.notes).trim() || null;
  if (body.table !== undefined) out.table = body.table === null ? null : String(body.table);
  if (body.status !== undefined) {
    if (!['confermata', 'annullata', 'arrivata', 'no_show'].includes(body.status)) errors.push('stato non valido');
    else out.status = body.status;
  }
  if (errors.length) throw new reservations.ValidationError(errors.join(', '));
  return out;
}

api.get('/config', (_req, res) => {
  res.json({ today: todayIn(config.timeZone), slotMinutes: config.slotMinutes });
});

api.get('/reservations', wrap(async (req, res) => {
  const date = DATE_RE.test(req.query.date || '') ? req.query.date : todayIn(config.timeZone);
  res.json(await reservations.listByDate(date));
}));

api.post('/reservations', wrap(async (req, res) => {
  const input = reservationInput(req.body, false);
  const out = await reservations.create({ ...input, source: 'manuale', createdBy: req.user });
  if (req.body.inboxId) {
    await db.query(
      `UPDATE inbox SET status='risolto', reservation_id=$2 WHERE id=$1 AND status='errore'`,
      [Number(req.body.inboxId), out.reservation.id],
    );
  }
  res.status(201).json(out);
}));

api.patch('/reservations/:id', wrap(async (req, res) => {
  const input = reservationInput(req.body, true);
  res.json(await reservations.update(Number(req.params.id), input));
}));

api.delete('/reservations/:id', wrap(async (req, res) => {
  await reservations.remove(Number(req.params.id));
  res.status(204).end();
}));

api.post('/reservations/:id/cancel', wrap(async (req, res) => {
  res.json(await reservations.cancel(Number(req.params.id), req.body.reason));
}));

// Tavoli
api.get('/tables', wrap(async (_req, res) => {
  const { rows } = await db.query('SELECT * FROM tables ORDER BY sort_order, name');
  res.json(rows);
}));

api.post('/tables', wrap(async (req, res) => {
  const { name, seats, area, sortOrder } = req.body;
  if (!name || !Number.isInteger(Number(seats)) || Number(seats) < 1) {
    throw new reservations.ValidationError('nome e posti sono obbligatori');
  }
  const { rows } = await db.query(
    'INSERT INTO tables (name, seats, area, sort_order) VALUES ($1,$2,$3,$4) RETURNING *',
    [String(name).trim(), Number(seats), area || null, Number(sortOrder) || 0],
  );
  res.status(201).json(rows[0]);
}));

api.patch('/tables/:id', wrap(async (req, res) => {
  const { rows } = await db.query(
    `UPDATE tables SET
       name = COALESCE($2, name), seats = COALESCE($3, seats), area = COALESCE($4, area),
       active = COALESCE($5, active), sort_order = COALESCE($6, sort_order)
     WHERE id = $1 RETURNING *`,
    [
      Number(req.params.id),
      req.body.name ?? null,
      req.body.seats != null ? Number(req.body.seats) : null,
      req.body.area ?? null,
      typeof req.body.active === 'boolean' ? req.body.active : null,
      req.body.sortOrder != null ? Number(req.body.sortOrder) : null,
    ],
  );
  if (!rows[0]) throw new reservations.NotFoundError('tavolo inesistente');
  res.json(rows[0]);
}));

// Coda di revisione: messaggi WhatsApp non interpretati
api.get('/inbox', wrap(async (req, res) => {
  const status = req.query.status || 'errore';
  const { rows } = await db.query(
    'SELECT * FROM inbox WHERE status = $1 ORDER BY received_at DESC LIMIT 200',
    [status],
  );
  res.json(rows);
}));

api.post('/inbox/:id/resolve', wrap(async (req, res) => {
  await db.query(`UPDATE inbox SET status='risolto' WHERE id=$1 AND status='errore'`, [Number(req.params.id)]);
  res.json({ ok: true });
}));

app.use('/api', api);

app.use((err, _req, res, _next) => {
  if (err instanceof reservations.ValidationError) return res.status(400).json({ error: err.message });
  if (err instanceof reservations.NotFoundError) return res.status(404).json({ error: err.message });
  if (err.code === '23505') return res.status(409).json({ error: 'elemento già esistente' });
  console.error(err);
  res.status(500).json({ error: 'errore interno' });
});

async function main() {
  for (let i = 1; ; i++) {
    try {
      await db.migrate();
      break;
    } catch (e) {
      if (i >= 10) throw e;
      console.log(`database non raggiungibile (${e.message}), nuovo tentativo...`);
      await new Promise((r) => setTimeout(r, 3000));
    }
  }
  app.listen(config.port, () => console.log(`in ascolto sulla porta ${config.port}`));
}

if (require.main === module) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}

module.exports = app;
