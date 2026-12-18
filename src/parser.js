'use strict';

const { todayIn, addDays, weekday, isValidDate } = require('./dates');

/*
 * Formato fisso dei messaggi (vedi FORMATO.md).
 *
 *   PRENOTAZIONE            MODIFICA 12             ANNULLA 12
 *   Nome: Rossi             Ora: 21:00              (motivo facoltativo)
 *   Data: 29/11
 *   Ora: 20:30
 *   Persone: 4
 *   Tel: 333 1234567
 *   Note: seggiolone
 *
 * I messaggi che non iniziano con una parola chiave vengono ignorati:
 * nel gruppo si può continuare a chiacchierare normalmente.
 */

const COMMANDS = {
  prenotazione: 'create',
  prenota: 'create',
  pren: 'create',
  nuova: 'create',
  modifica: 'update',
  mod: 'update',
  annulla: 'cancel',
  cancella: 'cancel',
  disdetta: 'cancel',
};

const FIELD_ALIASES = {
  nome: 'name',
  cliente: 'name',
  data: 'date',
  giorno: 'date',
  ora: 'time',
  orario: 'time',
  persone: 'partySize',
  coperti: 'partySize',
  pax: 'partySize',
  tel: 'phone',
  telefono: 'phone',
  cell: 'phone',
  cellulare: 'phone',
  note: 'notes',
  nota: 'notes',
  tavolo: 'table',
  promemoria: 'reminder',
  reminder: 'reminder',
};

const WEEKDAYS = {
  domenica: 0,
  lunedi: 1,
  martedi: 2,
  mercoledi: 3,
  giovedi: 4,
  venerdi: 5,
  sabato: 6,
};

function normalize(s) {
  return s
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '') // toglie gli accenti (lunedì -> lunedi)
    .trim();
}

// WhatsApp aggiunge *grassetto*, _corsivo_, ~barrato~: li togliamo
function stripFormatting(s) {
  return s.replace(/[*_~`]/g, '');
}

function parseDate(raw, ctx) {
  const v = normalize(raw);
  const today = todayIn(ctx.timeZone, ctx.now);

  if (v === 'oggi' || v === 'stasera') return { value: today };
  if (v === 'domani') return { value: addDays(today, 1) };
  if (v === 'dopodomani') return { value: addDays(today, 2) };

  if (v in WEEKDAYS) {
    const diff = (WEEKDAYS[v] - weekday(today) + 7) % 7; // oggi incluso
    return { value: addDays(today, diff) };
  }

  const m = v.match(/^(\d{1,2})[\/\-.](\d{1,2})(?:[\/\-.](\d{2}|\d{4}))?$/);
  if (!m) return { error: `data non valida "${raw}" (usa 29/11, 29/11/2026, oggi, domani o il giorno della settimana)` };

  const d = Number(m[1]);
  const mo = Number(m[2]);
  let y;
  if (m[3]) {
    y = Number(m[3].length === 2 ? `20${m[3]}` : m[3]);
  } else {
    y = Number(today.slice(0, 4));
    // senza anno: se la data è già passata si intende l'anno prossimo
    const candidate = `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    if (candidate < today) y += 1;
  }
  if (!isValidDate(y, mo, d)) return { error: `data inesistente "${raw}"` };

  const iso = `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
  if (iso < today) return { error: `la data ${raw} è nel passato` };
  return { value: iso };
}

function parseTime(raw) {
  const v = normalize(raw).replace(/^(ore|alle)\s+/, '');
  const m = v.match(/^(\d{1,2})(?:[:.](\d{2}))?$/);
  if (!m) return { error: `ora non valida "${raw}" (usa 20:30)` };
  const h = Number(m[1]);
  const min = Number(m[2] || 0);
  if (h > 23 || min > 59) return { error: `ora non valida "${raw}"` };
  return { value: `${String(h).padStart(2, '0')}:${String(min).padStart(2, '0')}` };
}

function parsePartySize(raw) {
  const m = normalize(raw).match(/^(\d{1,3})/);
  const n = m ? Number(m[1]) : NaN;
  if (!Number.isInteger(n) || n < 1 || n > 200) return { error: `numero di persone non valido "${raw}"` };
  return { value: n };
}

function parseYesNo(raw) {
  const v = normalize(raw);
  if (v === 'si') return { value: true };
  if (v === 'no') return { value: false };
  return { error: `promemoria non valido "${raw}" (usa si oppure no)` };
}

function parsePhone(raw) {
  const digits = raw.replace(/[^\d+]/g, '');
  if (digits.replace(/\D/g, '').length < 6) return { error: `telefono non valido "${raw}"` };
  return { value: digits };
}

/**
 * Analizza un messaggio. Restituisce null se il messaggio non è un comando
 * (va ignorato), altrimenti { command, id, fields, errors }.
 */
function parseMessage(text, ctx = {}) {
  const context = { timeZone: ctx.timeZone || 'Europe/Rome', now: ctx.now || new Date() };
  if (!text || typeof text !== 'string') return null;

  const lines = stripFormatting(text)
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length === 0) return null;

  const head = lines[0].match(/^([a-zA-Zàèéìòù]+)\s*[:#]?\s*(.*)$/);
  if (!head) return null;
  const command = COMMANDS[normalize(head[1])];
  if (!command) return null;

  const result = { command, id: null, fields: {}, errors: [] };
  const seen = new Set(); // campi presenti, anche se non validi
  const rest = head[2].trim();

  if (command === 'update' || command === 'cancel') {
    const idm = rest.match(/^#?(\d+)\b\s*(.*)$/);
    if (!idm) {
      result.errors.push(`indica il numero della prenotazione, es. "${head[1].toUpperCase()} 12"`);
    } else {
      result.id = Number(idm[1]);
      if (command === 'cancel' && idm[2]) result.fields.reason = idm[2];
    }
  }

  for (const line of lines.slice(1)) {
    const kv = line.match(/^([^:]+):\s*(.*)$/);
    if (!kv) {
      if (command === 'cancel') {
        result.fields.reason = [result.fields.reason, line].filter(Boolean).join(' ');
        continue;
      }
      result.errors.push(`riga non riconosciuta "${line}" (usa "Campo: valore")`);
      continue;
    }
    const key = FIELD_ALIASES[normalize(kv[1])];
    const value = kv[2].trim();
    if (key) seen.add(key);
    if (!key) {
      result.errors.push(`campo sconosciuto "${kv[1].trim()}"`);
      continue;
    }
    if (!value) {
      if (key !== 'notes' && key !== 'phone') result.errors.push(`campo "${kv[1].trim()}" vuoto`);
      continue;
    }

    let parsed;
    switch (key) {
      case 'date':
        parsed = parseDate(value, context);
        break;
      case 'time':
        parsed = parseTime(value);
        break;
      case 'partySize':
        parsed = parsePartySize(value);
        break;
      case 'phone':
        parsed = parsePhone(value);
        break;
      case 'reminder':
        parsed = parseYesNo(value);
        break;
      default:
        parsed = { value: value.slice(0, 500) };
    }
    if (parsed.error) result.errors.push(parsed.error);
    else result.fields[key] = parsed.value;
  }

  if (command === 'create') {
    const required = { name: 'Nome', date: 'Data', time: 'Ora', partySize: 'Persone' };
    for (const [k, label] of Object.entries(required)) {
      if (!seen.has(k)) {
        result.errors.push(`manca il campo "${label}"`);
      }
    }
  }

  if (command === 'update' && result.id && Object.keys(result.fields).length === 0 && result.errors.length === 0) {
    result.errors.push('nessun campo da modificare');
  }

  return result;
}

module.exports = { parseMessage };
