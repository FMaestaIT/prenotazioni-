'use strict';

// Utility di data/ora nel fuso del ristorante, senza dipendenze esterne.

function todayIn(timeZone, now = new Date()) {
  // en-CA produce YYYY-MM-DD
  return new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now);
}

function timeIn(timeZone, now = new Date()) {
  return new Intl.DateTimeFormat('en-GB', { timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(now);
}

function parseISODate(iso) {
  const [y, m, d] = iso.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d));
}

function toISODate(dt) {
  return dt.toISOString().slice(0, 10);
}

function addDays(iso, n) {
  const dt = parseISODate(iso);
  dt.setUTCDate(dt.getUTCDate() + n);
  return toISODate(dt);
}

function weekday(iso) {
  return parseISODate(iso).getUTCDay(); // 0 = domenica
}

function isValidDate(y, m, d) {
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

function toMinutes(hhmm) {
  const [h, m] = hhmm.split(':').map(Number);
  return h * 60 + m;
}

function formatIt(iso) {
  const giorni = ['dom', 'lun', 'mar', 'mer', 'gio', 'ven', 'sab'];
  const [y, m, d] = iso.split('-');
  return `${giorni[weekday(iso)]} ${d}/${m}/${y}`;
}

module.exports = { todayIn, timeIn, addDays, weekday, isValidDate, toMinutes, formatIt };
