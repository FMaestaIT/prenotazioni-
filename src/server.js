'use strict';

const path = require('path');
const express = require('express');
const config = require('./config');
const db = require('./db');
const reservations = require('./reservations');
const whatsapp = require('./whatsapp');
const auth = require('./auth');
const settings = require('./settings');
const reminders = require('./reminders');
const wa = require('./wa-client');
const push = require('./push');
const users = require('./users');
const { todayIn } = require('./dates');

const app = express();
app.disable('x-powered-by');
// un solo proxy davanti all'app (ingress di Container Apps): req.ip = IP reale del client
app.set('trust proxy', parseInt(process.env.TRUST_PROXY_HOPS || '1', 10));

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

// File accessibili senza login: servono alla pagina di accesso e all'installazione
// della web app (manifest, icone, service worker). Non contengono dati.
const PUBLIC_DIR = path.join(__dirname, '..', 'public');
const publicStatic = express.static(PUBLIC_DIR);
const PUBLIC_FILES = /^\/(login\.html|style\.css|manifest\.webmanifest|sw\.js|icons\/[\w.-]+\.png)$/;
app.use((req, res, next) => {
  if (!PUBLIC_FILES.test(req.path)) return next();
  if (req.path === '/sw.js' || req.path === '/login.html') res.set('Cache-Control', 'no-cache');
  return publicStatic(req, res, next);
});

// ---- Autenticazione: pagina di login + cookie di sessione -------------------
app.use(auth.router());
app.use(auth.requireSession);

app.use(express.static(PUBLIC_DIR));

const wrap = (fn) => (req, res, next) => fn(req, res).catch(next);

// ---- Profilo dell'utente collegato (accessibile anche con password provvisoria) ----

const me = express.Router();

me.get('/', (req, res) => {
  const { id, username, name, role, must_change, notify } = req.user;
  res.json({ id, username, name, role, mustChange: must_change, notify });
});

me.post('/password', wrap(async (req, res) => {
  const key = `pw|${req.user.id}`;
  if (!auth.allow(key, 10)) throw new reservations.ValidationError('troppi tentativi: riprova tra 15 minuti');
  const user = await users.changeOwnPassword(req.user.id, req.body.current, req.body.password);
  auth.forgive(key);
  // gli altri dispositivi vengono scollegati, notifiche comprese; questo si registra di nuovo da solo
  await db.query('DELETE FROM push_subscriptions WHERE user_id = $1', [user.id]);
  auth.startSession(req, res, user); // questo dispositivo resta collegato
  res.json({ ok: true });
}));

me.use(auth.requirePasswordChanged);

me.put('/notify', wrap(async (req, res) => {
  await users.setNotify(req.user.id, req.body.notify);
  res.json({ ok: true });
}));

me.get('/push-key', wrap(async (_req, res) => res.json({ key: await push.publicKey() })));

me.post('/push', wrap(async (req, res) => {
  await push.subscribe(req.user.id, req.body.subscription, `https://${req.hostname}`);
  res.status(201).json({ ok: true });
}));

me.delete('/push', wrap(async (req, res) => {
  await push.unsubscribe(req.user.id, req.body.endpoint);
  res.status(204).end();
}));

me.post('/push/test', wrap(async (req, res) => res.json({ devices: await push.sendTest(req.user.id) })));

app.use('/api/me', me);
app.use('/api', auth.requirePasswordChanged);

// ---- API -------------------------------------------------------------------

const api = express.Router();
// solo amministratori: configurazione, utenti e modifica dei tavoli
api.use(['/settings', '/users'], auth.requireAdmin);
api.post('/tables', auth.requireAdmin);
api.patch('/tables/:id', auth.requireAdmin);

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
  if (body.reminder !== undefined) out.reminder = body.reminder === true;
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
  const out = await reservations.create({ ...input, source: 'manuale', createdBy: req.user.name });
  if (req.body.inboxId) {
    await db.query(
      `UPDATE inbox SET status='risolto', reservation_id=$2 WHERE id=$1 AND status='errore'`,
      [Number(req.body.inboxId), out.reservation.id],
    );
  }
  push.notify('nuova', { reservation: out.reservation, actorId: req.user.id, note: out.warning ? 'tavolo da assegnare' : '' });
  res.status(201).json(out);
}));

api.patch('/reservations/:id', wrap(async (req, res) => {
  const input = reservationInput(req.body, true);
  const { previous, ...out } = await reservations.update(Number(req.params.id), { ...input, updatedBy: req.user.name });
  const event = reservations.changeEvent(previous, out.reservation);
  if (event) push.notify(event, { reservation: out.reservation, actorId: req.user.id });
  res.json(out);
}));

api.delete('/reservations/:id', wrap(async (req, res) => {
  const r = await reservations.remove(Number(req.params.id));
  if (r.status === 'confermata') push.notify('disdetta', { reservation: r, actorId: req.user.id, title: 'Prenotazione eliminata' });
  res.status(204).end();
}));

api.post('/reservations/:id/cancel', wrap(async (req, res) => {
  const out = await reservations.cancel(Number(req.params.id), req.body.reason, req.user.name);
  push.notify('disdetta', { reservation: out.reservation, actorId: req.user.id });
  res.json(out);
}));

api.post('/reservations/:id/reminder', wrap(async (req, res) => {
  res.json({ reservation: await reminders.sendNow(Number(req.params.id)) });
}));

// Utenti
api.get('/users', wrap(async (_req, res) => res.json(await users.list())));

const publicUser = ({ id, username, name, role, active, must_change }) => ({ id, username, name, role, active, must_change });

api.post('/users', wrap(async (req, res) => {
  res.status(201).json(publicUser(await users.create(req.body)));
}));

api.patch('/users/:id', wrap(async (req, res) => {
  if (Number(req.params.id) === req.user.id && req.body.password !== undefined) {
    throw new reservations.ValidationError('cambia la tua password dalla scheda Profilo');
  }
  res.json(publicUser(await users.update(Number(req.params.id), req.body)));
}));

// Impostazioni
const settingsView = (values) => ({
  values,
  defaults: settings.DEFAULTS,
  whatsapp: { configured: wa.isConfigured(), signed: Boolean(config.wa.appSecret) },
});

api.get('/settings', wrap(async (_req, res) => {
  res.json(settingsView(await settings.get()));
}));

api.put('/settings', wrap(async (req, res) => {
  res.json(settingsView(await settings.save(req.body)));
}));

api.post('/settings/test-reminder', wrap(async (req, res) => {
  res.json(await reminders.sendTest(req.body.phone));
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
      await auth.init();
      await users.bootstrap();
      break;
    } catch (e) {
      if (i >= 10) throw e;
      console.log(`database non raggiungibile (${e.message}), nuovo tentativo...`);
      await new Promise((r) => setTimeout(r, 3000));
    }
  }
  reminders.start();
  app.listen(config.port, () => console.log(`in ascolto sulla porta ${config.port}`));
}

if (require.main === module) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}

module.exports = app;
