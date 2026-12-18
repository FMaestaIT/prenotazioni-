'use strict';

const db = require('./db');
const config = require('./config');
const { toMinutes } = require('./dates');

const { NotFoundError, ValidationError } = require('./errors');

const SELECT = `
  SELECT r.*, t.name AS table_name, t.seats AS table_seats
  FROM reservations r LEFT JOIN tables t ON t.id = r.table_id`;

const RESET_REMINDER = `, reminder_status=NULL, reminder_claim=NULL, reminder_claimed_at=NULL, reminder_attempts=0,
  reminder_sent_at=NULL, reminder_answered_at=NULL, reminder_message_id=NULL, reminder_to=NULL, reminder_error=NULL`;

function overlaps(a, b) {
  return Math.abs(toMinutes(a) - toMinutes(b)) < config.slotMinutes;
}

/**
 * Sceglie il tavolo libero più piccolo che può ospitare il gruppo.
 * Restituisce null se non c'è posto (la prenotazione resta "da assegnare").
 */
async function findFreeTable(client, { date, time, partySize, excludeId }) {
  const { rows: tables } = await client.query(
    'SELECT * FROM tables WHERE active AND seats >= $1 ORDER BY seats, sort_order, id',
    [partySize],
  );
  if (tables.length === 0) return null;

  const { rows: busy } = await client.query(
    `SELECT table_id, time FROM reservations
     WHERE date = $1 AND status IN ('confermata', 'arrivata') AND table_id IS NOT NULL
       AND ($2::int IS NULL OR id <> $2)`,
    [date, excludeId || null],
  );
  return tables.find((t) => !busy.some((b) => b.table_id === t.id && overlaps(b.time, time))) || null;
}

async function tableConflict(client, { tableId, date, time, excludeId }) {
  const { rows } = await client.query(
    `SELECT id, time FROM reservations
     WHERE date = $1 AND table_id = $2 AND status IN ('confermata', 'arrivata')
       AND ($3::int IS NULL OR id <> $3)`,
    [date, tableId, excludeId || null],
  );
  return rows.find((r) => overlaps(r.time, time)) || null;
}

async function resolveTable(client, value) {
  if (value === null || value === undefined || value === '') return null;
  const { rows } = await client.query(
    'SELECT * FROM tables WHERE id::text = $1 OR lower(name) = lower($1)',
    [String(value).trim()],
  );
  if (!rows[0]) throw new ValidationError(`tavolo "${value}" inesistente`);
  return rows[0];
}

async function withTx(fn) {
  const client = await db.pool.connect();
  try {
    await client.query('BEGIN');
    // serializza le assegnazioni dei tavoli per evitare doppie prenotazioni
    await client.query('SELECT pg_advisory_xact_lock(42)');
    const out = await fn(client);
    await client.query('COMMIT');
    return out;
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    client.release();
  }
}

async function getById(id, client = db) {
  const { rows } = await client.query(`${SELECT} WHERE r.id = $1`, [id]);
  return rows[0] || null;
}

async function listByDate(date) {
  const { rows } = await db.query(
    `${SELECT} WHERE r.date = $1 ORDER BY r.time, r.id`,
    [date],
  );
  return rows;
}

/**
 * Crea una prenotazione. Se "table" è indicato lo usa (verificando i conflitti),
 * altrimenti assegna automaticamente un tavolo libero.
 */
async function create(data) {
  return withTx(async (client) => {
    let tableId = null;
    let warning = null;
    if (data.table) {
      const t = await resolveTable(client, data.table);
      const c = await tableConflict(client, { tableId: t.id, date: data.date, time: data.time });
      if (c) throw new ValidationError(`il tavolo ${t.name} è già occupato alle ${c.time} (prenotazione #${c.id})`);
      if (t.seats < data.partySize) warning = `il tavolo ${t.name} ha solo ${t.seats} posti`;
      tableId = t.id;
    } else {
      const t = await findFreeTable(client, data);
      tableId = t ? t.id : null;
      if (!t) warning = 'nessun tavolo libero adatto: da assegnare a mano';
    }

    const { rows } = await client.query(
      `INSERT INTO reservations (name, phone, date, time, party_size, notes, table_id, source, created_by, wa_message_id, reminder_optout)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING id`,
      [
        data.name,
        data.phone || null,
        data.date,
        data.time,
        data.partySize,
        data.notes || null,
        tableId,
        data.source || 'manuale',
        data.createdBy || null,
        data.waMessageId || null,
        data.reminder === false,
      ],
    );
    return { reservation: await getById(rows[0].id, client), warning };
  });
}

async function update(id, changes) {
  return withTx(async (client) => {
    const current = await getById(id, client);
    if (!current) throw new NotFoundError(`prenotazione #${id} inesistente`);
    if (current.status === 'annullata' && !changes.status) {
      throw new ValidationError(`la prenotazione #${id} è annullata`);
    }

    const next = {
      name: changes.name ?? current.name,
      phone: changes.phone !== undefined ? changes.phone : current.phone,
      date: changes.date ?? current.date,
      time: changes.time ?? current.time,
      partySize: changes.partySize ?? current.party_size,
      notes: changes.notes !== undefined ? changes.notes : current.notes,
      status: changes.status ?? current.status,
      tableId: current.table_id,
      reminderOptout: changes.reminder !== undefined ? !changes.reminder : current.reminder_optout,
    };
    // nuova data, ora o telefono (o prenotazione riattivata): il promemoria già inviato non vale più
    const resetReminder =
      next.date !== current.date ||
      next.time !== current.time ||
      next.phone !== current.phone ||
      (current.status === 'annullata' && next.status !== 'annullata');

    let warning = null;
    const slotChanged =
      next.date !== current.date || next.time !== current.time || next.partySize !== current.party_size;

    if (changes.table !== undefined) {
      if (changes.table === null || changes.table === '') {
        next.tableId = null;
      } else {
        const t = await resolveTable(client, changes.table);
        const c = await tableConflict(client, { tableId: t.id, date: next.date, time: next.time, excludeId: id });
        if (c) throw new ValidationError(`il tavolo ${t.name} è già occupato alle ${c.time} (prenotazione #${c.id})`);
        if (t.seats < next.partySize) warning = `il tavolo ${t.name} ha solo ${t.seats} posti`;
        next.tableId = t.id;
      }
    } else if (slotChanged) {
      // data/ora/persone cambiate: verifica che il tavolo vada ancora bene, altrimenti riassegna
      const stillOk =
        next.tableId &&
        (current.table_seats || 0) >= next.partySize &&
        !(await tableConflict(client, { tableId: next.tableId, date: next.date, time: next.time, excludeId: id }));
      if (!stillOk) {
        const t = await findFreeTable(client, { ...next, excludeId: id });
        next.tableId = t ? t.id : null;
        if (!t) warning = 'nessun tavolo libero adatto: da assegnare a mano';
      }
    }

    await client.query(
      `UPDATE reservations SET name=$1, phone=$2, date=$3, time=$4, party_size=$5, notes=$6,
         status=$7, table_id=$8, reminder_optout=$10, updated_by=$11, updated_at=now()
         ${resetReminder ? RESET_REMINDER : ''} WHERE id=$9`,
      [next.name, next.phone, next.date, next.time, next.partySize, next.notes, next.status, next.tableId, id, next.reminderOptout, changes.updatedBy || null],
    );
    return { reservation: await getById(id, client), previous: current, warning };
  });
}

async function cancel(id, reason, updatedBy) {
  const current = await getById(id);
  if (!current) throw new NotFoundError(`prenotazione #${id} inesistente`);
  if (current.status === 'annullata') throw new ValidationError(`la prenotazione #${id} è già annullata`);
  await db.query(
    `UPDATE reservations SET status='annullata', cancel_reason=$2, updated_by=$3, updated_at=now() WHERE id=$1`,
    [id, reason || null, updatedBy || null],
  );
  return { reservation: await getById(id) };
}

/** Elimina definitivamente una prenotazione (per errori di inserimento, doppioni, test). */
async function remove(id) {
  const { rows } = await db.query('DELETE FROM reservations WHERE id = $1 RETURNING *', [id]);
  if (!rows[0]) throw new NotFoundError(`prenotazione #${id} inesistente`);
  return rows[0];
}

/** Evento da notificare dopo una modifica, null se riguarda solo dettagli (note, arrivo, telefono). */
function changeEvent(previous, r) {
  if (r.status === 'annullata') return previous.status === 'annullata' ? null : 'disdetta';
  const keys = ['name', 'date', 'time', 'party_size', 'table_id'];
  return previous.status === 'annullata' || keys.some((k) => previous[k] !== r[k]) ? 'modifica' : null;
}

module.exports = { changeEvent, create, update, cancel, remove, getById, listByDate, NotFoundError, ValidationError };
