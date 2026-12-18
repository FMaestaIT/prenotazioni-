'use strict';

// Esegue public/sw.js con le API del browser simulate.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

function load(clients = []) {
  const on = {};
  const shown = [];
  const opened = [];
  const self = {
    addEventListener: (k, f) => { on[k] = f; },
    registration: { showNotification: async (title, o) => shown.push({ title, ...o }) },
    clients: { matchAll: async () => clients, openWindow: async (u) => opened.push(u) },
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../public/sw.js'), 'utf8'), { self, URL, caches: {}, fetch });
  const fire = async (k, e) => { let p; on[k]({ ...e, waitUntil: (x) => { p = x; } }); await p; };
  return { fire, shown, opened };
}

test('push: mostra la notifica e aggiorna le finestre aperte', async () => {
  const msgs = [];
  const sw = load([{ postMessage: (m) => msgs.push(m.type) }]);
  await sw.fire('push', { data: { json: () => ({ title: 'Nuova', body: 'Rossi', tag: 'p1', url: '/?id=1' }) } });
  assert.equal(sw.shown[0].title, 'Nuova');
  assert.equal(sw.shown[0].data.url, '/?id=1');
  assert.deepEqual(msgs, ['aggiorna']);
  await sw.fire('push', { data: null });
  assert.equal(sw.shown.length, 2, 'compare sempre una notifica, come richiede iOS');
});

test('tocco sulla notifica: riusa la finestra aperta o ne apre una', async () => {
  const notification = { close() {}, data: { url: '/?id=1' } };
  const closed = load();
  await closed.fire('notificationclick', { notification });
  assert.deepEqual(closed.opened, ['/?id=1']);
  const msgs = [];
  const open = load([{ postMessage: (m) => msgs.push(m), focus: async () => msgs.push('focus') }]);
  await open.fire('notificationclick', { notification });
  assert.equal(msgs[0].type, 'apri');
  assert.equal(msgs[1], 'focus');
  assert.equal(open.opened.length, 0);
});
