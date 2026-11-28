'use strict';

const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

const state = { day: null, today: null, tables: [] };

function setOffline(off) {
  $('#net-error').hidden = !off;
}

async function api(path, opts = {}) {
  let res;
  try {
    res = await fetch(`/api${path}`, {
      ...opts,
      headers: { 'Content-Type': 'application/json' },
      body: opts.body ? JSON.stringify(opts.body) : undefined,
    });
  } catch (e) {
    setOffline(true);
    throw new Error('connessione assente');
  }
  setOffline(false);
  if (res.status === 401) {
    location.href = '/login.html';
    throw new Error('sessione scaduta');
  }
  const data = res.status === 204 ? null : await res.json().catch(() => null);
  if (!res.ok) throw new Error(data?.error || `errore ${res.status}`);
  return data;
}

function shiftDay(iso, n) {
  const d = new Date(`${iso}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

const STATUS_LABEL = { confermata: '', arrivata: 'arrivata', no_show: 'non presentata', annullata: 'annullata' };

// ---- Tab -------------------------------------------------------------------

document.querySelectorAll('nav button').forEach((b) =>
  b.addEventListener('click', () => {
    document.querySelectorAll('nav button').forEach((x) => x.classList.toggle('active', x === b));
    for (const t of ['day', 'tables', 'inbox']) $(`#tab-${t}`).hidden = t !== b.dataset.tab;
    if (b.dataset.tab === 'tables') loadTables();
    if (b.dataset.tab === 'inbox') loadInbox();
  }),
);

// ---- Giorno ----------------------------------------------------------------

let lastList = [];

async function loadDay() {
  $('#day').value = state.day;
  const list = await api(`/reservations?date=${state.day}`);
  lastList = list;
  const active = list.filter((r) => r.status !== 'annullata');
  const covers = active.reduce((s, r) => s + r.party_size, 0);
  const unassigned = active.filter((r) => !r.table_id).length;
  $('#day-stats').textContent =
    `${active.length} prenotazioni · ${covers} coperti` + (unassigned ? ` · ${unassigned} senza tavolo` : '');

  $('#res-list').innerHTML = list.length
    ? list
        .map(
          (r) => `
      <div class="card ${r.status}" data-id="${r.id}">
        <div class="time">${esc(r.time)}</div>
        <div>
          <div class="name">${esc(r.name)} · ${r.party_size} pers.</div>
          <div class="meta">#${r.id}${r.phone ? ` · ${esc(r.phone)}` : ''}${r.notes ? ` · ${esc(r.notes)}` : ''}${r.source === 'whatsapp' ? ` · via WhatsApp${r.created_by ? ` (${esc(r.created_by)})` : ''}` : ''}</div>
        </div>
        <div>
          ${STATUS_LABEL[r.status] ? `<span class="pill ${r.status}">${STATUS_LABEL[r.status]}</span>` : ''}
          ${r.status === 'annullata' ? '' : r.table_name ? `<span class="pill">${esc(r.table_name)}</span>` : '<span class="pill unassigned">da assegnare</span>'}
        </div>
      </div>`,
        )
        .join('')
    : '<p class="empty">Nessuna prenotazione</p>';
}

$('#res-list').addEventListener('click', (e) => {
  const card = e.target.closest('.card');
  if (card) openReservation(lastList.find((r) => r.id === Number(card.dataset.id)));
});
$('#prev-day').onclick = () => { state.day = shiftDay(state.day, -1); loadDay(); };
$('#next-day').onclick = () => { state.day = shiftDay(state.day, 1); loadDay(); };
$('#today').onclick = () => { state.day = state.today; loadDay(); };
$('#day').onchange = (e) => { if (e.target.value) { state.day = e.target.value; loadDay(); } };
$('#new-res').onclick = () => openReservation(null);

// ---- Dialog prenotazione ---------------------------------------------------

async function ensureTables() {
  if (!state.tables.length) state.tables = await api('/tables');
}

async function openReservation(r, prefill = {}) {
  await ensureTables();
  const f = $('#res-form');
  f.reset();
  $('#res-error').textContent = '';
  f.table.innerHTML =
    `<option value="">${r ? 'Nessun tavolo' : 'Assegna automaticamente'}</option>` +
    state.tables.filter((t) => t.active).map((t) => `<option value="${t.id}">${esc(t.name)} (${t.seats})</option>`).join('');

  $('#res-title').textContent = r ? `Prenotazione #${r.id}` : 'Nuova prenotazione';
  $('#status-field').hidden = !r;
  $('#res-delete').hidden = !r;
  f.id.value = r?.id || '';
  f.inboxId.value = prefill.inboxId || '';
  f.name.value = r?.name || '';
  f.date.value = r?.date || state.day;
  f.time.value = r?.time || '20:00';
  f.partySize.value = r?.party_size || 2;
  f.phone.value = r?.phone || '';
  f.notes.value = r?.notes || '';
  f.table.value = r?.table_id || '';
  f.status.value = r?.status || 'confermata';
  $('#res-source').hidden = !prefill.source;
  $('#res-source').textContent = prefill.source || '';
  $('#res-dialog').showModal();
}

$('#res-cancel').onclick = () => $('#res-dialog').close();

$('#res-delete').onclick = async () => {
  const f = $('#res-form');
  const id = f.id.value;
  if (!id) return;
  if (!confirm(`Eliminare definitivamente la prenotazione #${id} di ${f.name.value}?\n\nPer una disdetta del cliente usa invece lo stato "Annullata".`)) return;
  try {
    await api(`/reservations/${id}`, { method: 'DELETE' });
    $('#res-dialog').close();
    await loadDay();
  } catch (err) {
    $('#res-error').textContent = err.message;
  }
};

$('#res-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = e.target;
  const body = {
    name: f.name.value,
    date: f.date.value,
    time: f.time.value,
    partySize: Number(f.partySize.value),
    phone: f.phone.value,
    notes: f.notes.value,
  };
  try {
    let out;
    if (f.id.value) {
      body.table = f.table.value || null;
      body.status = f.status.value;
      out = await api(`/reservations/${f.id.value}`, { method: 'PATCH', body });
    } else {
      if (f.table.value) body.table = f.table.value;
      if (f.inboxId.value) body.inboxId = Number(f.inboxId.value);
      out = await api('/reservations', { method: 'POST', body });
    }
    $('#res-dialog').close();
    if (out.warning) alertSoft(out.warning);
    state.day = body.date;
    await loadDay();
    refreshInboxCount();
  } catch (err) {
    $('#res-error').textContent = err.message;
  }
});

function alertSoft(msg) {
  $('#day-stats').insertAdjacentHTML('afterend', `<p class="error" id="soft">⚠️ ${esc(msg)}</p>`);
  setTimeout(() => document.getElementById('soft')?.remove(), 6000);
}

// ---- Tavoli ----------------------------------------------------------------

async function loadTables() {
  state.tables = await api('/tables');
  $('#tables-body').innerHTML =
    state.tables
      .map(
        (t) => `<tr>
      <td>${esc(t.name)}</td><td>${t.seats}</td><td>${esc(t.area || '')}</td>
      <td><input type="checkbox" data-id="${t.id}" ${t.active ? 'checked' : ''} style="width:auto"></td>
    </tr>`,
      )
      .join('') || '<tr><td colspan="4" class="empty">Aggiungi i tavoli della sala per l\'assegnazione automatica</td></tr>';
}

$('#tables-body').addEventListener('change', async (e) => {
  if (e.target.type !== 'checkbox') return;
  await api(`/tables/${e.target.dataset.id}`, { method: 'PATCH', body: { active: e.target.checked } });
  state.tables = [];
});

$('#table-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = e.target;
  try {
    await api('/tables', { method: 'POST', body: { name: f.name.value, seats: Number(f.seats.value), area: f.area.value } });
    f.reset();
    loadTables();
  } catch (err) {
    alert(err.message);
  }
});

// ---- Da verificare ---------------------------------------------------------

let inboxItems = [];

async function loadInbox() {
  inboxItems = await api('/inbox?status=errore');
  setInboxCount(inboxItems.length);
  $('#inbox-list').innerHTML =
    inboxItems
      .map(
        (m) => `<div class="inbox-item" data-id="${m.id}">
      <div class="meta">${esc(m.sender_name || m.sender)} · ${new Date(m.received_at).toLocaleString('it-IT')}</div>
      <pre class="source">${esc(m.body)}</pre>
      <div class="err">${esc(m.error)}</div>
      <div class="actions">
        <button data-act="resolve">Ignora</button>
        <button data-act="create" class="primary">Crea prenotazione</button>
      </div>
    </div>`,
      )
      .join('') || '<p class="empty">Nessun messaggio da verificare 👍</p>';
}

$('#inbox-list').addEventListener('click', async (e) => {
  const act = e.target.dataset.act;
  if (!act) return;
  const item = inboxItems.find((m) => m.id === Number(e.target.closest('.inbox-item').dataset.id));
  if (act === 'resolve') {
    await api(`/inbox/${item.id}/resolve`, { method: 'POST', body: {} });
    loadInbox();
  } else {
    await openReservation(null, { inboxId: item.id, source: item.body });
    $('#res-dialog').addEventListener('close', loadInbox, { once: true });
  }
});

function setInboxCount(n) {
  const b = $('#inbox-count');
  b.hidden = !n;
  b.textContent = n;
}

async function refreshInboxCount() {
  setInboxCount((await api('/inbox?status=errore')).length);
}

// ---- Avvio -----------------------------------------------------------------

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('/sw.js').catch(() => {});
}

// aggiorna subito quando l'app torna in primo piano (es. riaperta dal telefono)
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && state.day && !$('#res-dialog').open) loadDay().catch(() => {});
});

(async () => {
  const cfg = await api('/config');
  state.today = cfg.today;
  state.day = cfg.today;
  await loadDay();
  refreshInboxCount();
  // aggiorna ogni 30 secondi per vedere le prenotazioni arrivate dal gruppo
  setInterval(() => {
    if (!$('#res-dialog').open && !$('#tab-day').hidden) loadDay().catch(() => {});
    refreshInboxCount().catch(() => {});
  }, 30000);
})();
