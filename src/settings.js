'use strict';

// Impostazioni modificabili dalla dashboard, salvate nel database.
// Le credenziali WhatsApp restano nelle variabili d'ambiente.

const db = require('./db');
const { ValidationError } = require('./errors');

const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;

const bool = (def) => ({ def, check: (v) => typeof v === 'boolean' || 'valore non valido' });
const int = (def, min, max) => ({
  def,
  check: (v) => (Number.isInteger(v) && v >= min && v <= max) || `deve essere un numero intero tra ${min} e ${max}`,
});
const text = (def, max, { required = true, re, hint } = {}) => ({
  def,
  trim: true,
  check: (v) => {
    if (typeof v !== 'string') return 'valore non valido';
    if (required && !v) return 'campo obbligatorio';
    if (v.length > max) return `massimo ${max} caratteri`;
    return !v || !re || re.test(v) || hint;
  },
});
const oneOf = (def, values) => ({ def, check: (v) => values.includes(v) || 'valore non valido' });

const FIELDS = {
  reminderEnabled: { label: 'Promemoria attivi', ...bool(false) },
  restaurantName: { label: 'Nome del ristorante', ...text('', 60, { required: false }) },
  reminderLeadHours: { label: 'Anticipo', ...int(24, 1, 168) },
  reminderCutoffHours: { label: 'Limite minimo', ...int(2, 0, 167) },
  reminderWindowStart: { label: 'Invio dalle', ...text('10:00', 5, { re: TIME, hint: 'ora non valida' }) },
  reminderWindowEnd: { label: 'Invio alle', ...text('21:00', 5, { re: TIME, hint: 'ora non valida' }) },
  reminderMinParty: { label: 'Persone minime', ...int(1, 1, 200) },
  reminderLastMinute: { label: 'Prenotazioni dell\'ultimo momento', ...bool(false) },
  defaultCountryCode: { label: 'Prefisso internazionale', ...text('39', 3, { re: /^[1-9]\d{0,2}$/, hint: 'solo cifre, es. 39' }) },
  templateName: {
    label: 'Nome del template',
    ...text('promemoria_prenotazione', 512, { re: /^[a-z0-9_]+$/, hint: 'solo minuscole, numeri e _' }),
  },
  templateLanguage: { label: 'Lingua del template', ...text('it', 10, { re: /^[a-z]{2,3}(_[A-Z]{2})?$/, hint: 'es. it oppure en_US' }) },
  onDecline: { label: 'Se il cliente disdice', ...oneOf('annulla', ['annulla', 'segnala']) },
  confirmReply: {
    label: 'Risposta alla conferma',
    ...text('Grazie {nome}, la prenotazione per {data} alle {ora} è confermata. A presto!', 1000, { required: false }),
  },
  declineReply: {
    label: 'Risposta alla disdetta',
    ...text('Grazie per averci avvisato, {nome}. Abbiamo registrato la disdetta per {data} alle {ora}.', 1000, { required: false }),
  },
  pushShowNames: { label: 'Nome del cliente nelle notifiche', ...bool(true) },
  notifyStaff: { label: 'Avviso allo staff', ...oneOf('disdette', ['nessuno', 'disdette', 'tutte']) },
};

const DEFAULTS = Object.fromEntries(Object.entries(FIELDS).map(([k, f]) => [k, f.def]));

async function get() {
  const { rows } = await db.query('SELECT key, value FROM settings');
  const out = { ...DEFAULTS };
  for (const { key, value } of rows) if (key in FIELDS) out[key] = value;
  return out;
}

async function save(input) {
  const errors = [];
  const changes = {};
  for (const [key, raw] of Object.entries(input && typeof input === 'object' ? input : {})) {
    const f = Object.hasOwn(FIELDS, key) ? FIELDS[key] : null;
    if (!f) {
      errors.push(`impostazione sconosciuta "${key}"`);
      continue;
    }
    const value = f.trim && typeof raw === 'string' ? raw.trim() : raw;
    const ok = f.check(value);
    if (ok !== true) errors.push(`${f.label}: ${ok}`);
    else changes[key] = value;
  }
  const next = { ...(await get()), ...changes };
  if (next.reminderCutoffHours >= next.reminderLeadHours) errors.push('Il limite minimo deve essere inferiore all\'anticipo');
  if (next.reminderWindowStart >= next.reminderWindowEnd) errors.push('La fascia oraria di invio deve iniziare prima di finire');
  if (next.reminderEnabled && !next.restaurantName) errors.push('Per attivare i promemoria indica il nome del ristorante');
  if (errors.length) throw new ValidationError(errors.join('\n'));

  const keys = Object.keys(changes);
  if (keys.length) {
    // un'unica istruzione: o si salvano tutte o nessuna
    await db.query(
      `INSERT INTO settings (key, value)
       SELECT k, v::jsonb FROM unnest($1::text[], $2::text[]) AS x(k, v)
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
      [keys, keys.map((k) => JSON.stringify(changes[k]))],
    );
  }
  return next;
}

module.exports = { get, save, DEFAULTS };
