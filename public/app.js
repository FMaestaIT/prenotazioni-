'use strict';

const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

const state = { day: null, today: null, tables: [], me: null };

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

const REMINDER = {
  in_invio: { pill: 'invio in corso', text: 'Promemoria in invio' },
  inviato: { pill: 'in attesa di conferma', text: 'Promemoria inviato, in attesa di risposta' },
  confermato: { pill: 'presenza confermata', text: 'Il cliente ha confermato la presenza' },
  disdetto: { pill: 'cliente disdice', text: 'Il cliente ha disdetto' },
  errore: { pill: 'promemoria fallito', text: 'Promemoria non riuscito' },
};

// ---- Tab -------------------------------------------------------------------

const TABS = {
  day: () => loadDay(),
  inbox: () => loadInbox(),
  tables: () => loadTables(),
  users: () => loadUsers(),
  settings: () => loadSettings(),
  profile: () => loadProfile(),
};

function showTab(name) {
  document.querySelectorAll('nav button').forEach((x) => x.classList.toggle('active', x.dataset.tab === name));
  for (const t of Object.keys(TABS)) $(`#tab-${t}`).hidden = t !== name;
  TABS[name]().catch((e) => console.error(e));
}

document.querySelectorAll('nav button').forEach((b) => b.addEventListener('click', () => showTab(b.dataset.tab)));

// ---- Giorno ----------------------------------------------------------------

let lastList = [];

async function loadDay() {
  $('#day').value = state.day;
  const list = await api(`/reservations?date=${state.day}`);
  lastList = list;
  const active = list.filter((r) => r.status !== 'annullata');
  const covers = active.reduce((s, r) => s + r.party_size, 0);
  const unassigned = active.filter((r) => !r.table_id).length;
  const waiting = active.filter((r) => r.reminder_status === 'inviato').length;
  $('#day-stats').textContent =
    `${active.length} prenotazioni · ${covers} coperti` + (unassigned ? ` · ${unassigned} senza tavolo` : '') + (waiting ? ` · ${waiting} in attesa di conferma` : '');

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
        <div class="pills">
          ${r.status === 'confermata' && REMINDER[r.reminder_status] ? `<span class="pill rem-${r.reminder_status}">${REMINDER[r.reminder_status].pill}</span>` : ''}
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
  f.reminder.checked = !r?.reminder_optout;
  showReminder(r);
  $('#res-history').hidden = !r?.created_by && !r?.updated_by;
  $('#res-history').textContent = [r?.created_by && `Inserita da ${r.created_by}`, r?.updated_by && `ultima modifica: ${r.updated_by}`].filter(Boolean).join(' · ');
  $('#res-source').hidden = !prefill.source;
  $('#res-source').textContent = prefill.source || '';
  $('#res-dialog').showModal();
}

function showReminder(r) {
  const info = REMINDER[r?.reminder_status];
  const canSend = r && r.status === 'confermata' && r.phone && !r.reminder_optout && !['in_invio', 'confermato'].includes(r.reminder_status);
  $('#reminder-info').hidden = !info && !canSend;
  $('#reminder-text').textContent = info
    ? info.text + (r.reminder_status === 'errore' && r.reminder_error ? `: ${r.reminder_error}` : '')
    : 'Promemoria non ancora inviato';
  $('#reminder-send').hidden = !canSend;
  $('#reminder-send').textContent = info ? 'Invia di nuovo' : 'Invia ora';
}

$('#reminder-send').onclick = async (e) => {
  const id = Number($('#res-form').id.value);
  const btn = e.target;
  btn.disabled = true;
  $('#res-error').textContent = '';
  try {
    showReminder((await api(`/reservations/${id}/reminder`, { method: 'POST', body: {} })).reservation);
  } catch (err) {
    $('#res-error').textContent = err.message;
  } finally {
    btn.disabled = false;
    loadDay().catch(() => {});
  }
};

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
    reminder: f.reminder.checked,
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

// ---- Impostazioni ----------------------------------------------------------

function showResult(sel, msg, ok) {
  $(sel).textContent = msg;
  $(sel).classList.toggle('ok', ok);
}

function fillSettings({ values, whatsapp }) {
  const f = $('#settings-form');
  for (const [k, v] of Object.entries(values)) {
    const el = f.elements[k];
    if (!el) continue;
    if (el.type === 'checkbox') el.checked = v;
    else el.value = v;
  }
  const problem = !whatsapp.configured
    ? 'WhatsApp non è configurato sul server: i promemoria non partono finché mancano WA_ACCESS_TOKEN e WA_PHONE_NUMBER_ID.'
    : !whatsapp.signed
      ? 'WA_APP_SECRET non è impostata: chiunque potrebbe inviare conferme o disdette false.'
      : '';
  $('#wa-state').hidden = !problem;
  $('#wa-state').textContent = problem;
}

async function loadSettings() {
  showResult('#settings-result', '', false);
  fillSettings(await api('/settings'));
}

function readSettings() {
  const out = {};
  for (const el of $('#settings-form').elements) {
    if (!el.name) continue;
    out[el.name] = el.type === 'checkbox' ? el.checked : el.type === 'number' ? Number(el.value) : el.value;
  }
  return out;
}

$('#settings-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    fillSettings(await api('/settings', { method: 'PUT', body: readSettings() }));
    showResult('#settings-result', 'Impostazioni salvate', true);
  } catch (err) {
    showResult('#settings-result', err.message, false);
  }
});

$('#test-send').onclick = async (e) => {
  e.target.disabled = true;
  showResult('#test-result', 'Invio in corso...', true);
  try {
    // la prova usa i valori a schermo, quindi prima si salvano
    fillSettings(await api('/settings', { method: 'PUT', body: readSettings() }));
    const { to } = await api('/settings/test-reminder', { method: 'POST', body: { phone: $('#test-phone').value } });
    showResult('#test-result', `Impostazioni salvate e prova inviata a +${to}`, true);
  } catch (err) {
    showResult('#test-result', err.message, false);
  } finally {
    e.target.disabled = false;
  }
};

// ---- Utenti ----------------------------------------------------------------

const ROLE_LABEL = { admin: 'Amministratore', operatore: 'Operatore' };
let userList = [];

async function loadUsers() {
  userList = await api('/users');
  $('#user-list').innerHTML = userList
    .map(
      (u) => `<button class="card user ${u.active ? '' : 'off'}" data-id="${u.id}">
      <span><span class="name">${esc(u.name)}</span><br><span class="meta">${esc(u.username)} · ${
        u.last_login_at ? `ultimo accesso ${new Date(u.last_login_at).toLocaleDateString('it-IT')}` : 'mai entrato'
      }</span></span>
      <span class="pill">${u.active ? ROLE_LABEL[u.role] : 'Disattivato'}</span>
    </button>`,
    )
    .join('');
}

// password leggibile da dettare, senza caratteri ambigui
function randomPassword() {
  const chars = 'abcdefghjkmnpqrstuvwxyz23456789';
  const out = [];
  while (out.length < 12) {
    const [n] = crypto.getRandomValues(new Uint8Array(1));
    if (n < 248) out.push(chars[n % 31]); // scarta i valori che favorirebbero alcune lettere
  }
  return out.join('').replace(/(.{4})(?=.)/g, '$1-');
}

function openUser(u) {
  const f = $('#user-form');
  f.reset();
  $('#user-error').textContent = '';
  $('#user-title').textContent = u ? u.name : 'Nuovo utente';
  f.id.value = u?.id || '';
  f.name.value = u?.name || '';
  f.username.value = u?.username || '';
  f.username.disabled = Boolean(u);
  f.role.value = u?.role || 'operatore';
  f.active.checked = u ? u.active : true;
  f.password.value = u ? '' : randomPassword();
  f.password.required = !u;
  $('#user-pw').hidden = u?.id === state.me.id;
  $('#user-pw-label').textContent = u ? 'Nuova password provvisoria (vuoto per non cambiarla)' : 'Password provvisoria da comunicare';
  $('#user-active').hidden = !u;
  $('#user-dialog').showModal();
}

$('#new-user').onclick = () => openUser(null);
$('#user-cancel').onclick = () => $('#user-dialog').close();
$('#user-list').addEventListener('click', (e) => {
  const card = e.target.closest('.card');
  if (card) openUser(userList.find((u) => u.id === Number(card.dataset.id)));
});

$('#user-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = e.target;
  const body = { name: f.name.value, role: f.role.value };
  if (f.password.value) body.password = f.password.value;
  try {
    if (f.id.value) await api(`/users/${f.id.value}`, { method: 'PATCH', body: { ...body, active: f.active.checked } });
    else await api('/users', { method: 'POST', body: { ...body, username: f.username.value } });
    $('#user-dialog').close();
    if (Number(f.id.value) === state.me.id) location.reload();
    else await loadUsers();
  } catch (err) {
    $('#user-error').textContent = err.message;
  }
});

// ---- Profilo e notifiche ---------------------------------------------------

const pushSupported = 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
const isIos = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

async function currentSubscription() {
  if (!pushSupported) return null;
  const reg = await navigator.serviceWorker.getRegistration();
  return reg ? reg.pushManager.getSubscription() : null;
}

const saveSubscription = (sub) => api('/me/push', { method: 'POST', body: { subscription: sub.toJSON() } });

/** All'avvio riallinea il server: il dispositivo può aver cambiato utente o indirizzo. */
async function syncPush() {
  const sub = await currentSubscription();
  if (sub) await saveSubscription(sub);
}

async function loadProfile() {
  $('#password-form').username.value = state.me.username;
  document.querySelectorAll('#notify-box input').forEach((x) => { x.checked = state.me.notify.includes(x.value); });
  const sub = await currentSubscription().catch(() => null);
  const blocked = pushSupported && Notification.permission === 'denied';
  $('#push-toggle').hidden = !pushSupported || (blocked && !sub);
  $('#push-toggle').textContent = sub ? 'Disattiva notifiche' : 'Attiva notifiche';
  $('#push-toggle').classList.toggle('primary', !sub);
  $('#push-test').hidden = !sub;
  $('#push-state').textContent = !pushSupported
    ? isIos
      ? 'Su iPhone e iPad servono iOS 16.4 o successivo e l\'app installata: Condividi → Aggiungi alla schermata Home, poi aprila dall\'icona.'
      : 'Questo browser non supporta le notifiche, oppure la pagina non è in HTTPS.'
    : blocked
      ? 'Le notifiche sono bloccate: consentile nelle impostazioni del telefono o del browser per questa app.'
      : sub
        ? 'Le notifiche sono attive.'
        : 'Ricevi un avviso anche con l\'app chiusa.';
}

$('#push-toggle').onclick = async (e) => {
  const btn = e.target;
  btn.disabled = true;
  showResult('#push-result', '', false);
  try {
    const sub = await currentSubscription();
    if (sub) {
      await api('/me/push', { method: 'DELETE', body: { endpoint: sub.endpoint } });
      await sub.unsubscribe();
    } else if ((await Notification.requestPermission()) === 'granted') {
      const { key } = await api('/me/push-key');
      const raw = atob(key.replace(/-/g, '+').replace(/_/g, '/'));
      const reg = await navigator.serviceWorker.ready;
      const created = await reg.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: Uint8Array.from(raw, (c) => c.charCodeAt(0)),
      });
      try {
        await saveSubscription(created);
      } catch (err) {
        await created.unsubscribe();
        throw err;
      }
    }
  } catch (err) {
    showResult('#push-result', `Operazione non riuscita: ${err.message}`, false);
  }
  btn.disabled = false;
  loadProfile();
};

$('#push-test').onclick = async () => {
  try {
    await api('/me/push/test', { method: 'POST', body: {} });
    showResult('#push-result', 'Notifica inviata', true);
  } catch (err) {
    showResult('#push-result', err.message, false);
  }
};

$('#notify-box').addEventListener('change', async () => {
  const notify = [...document.querySelectorAll('#notify-box input:checked')].map((x) => x.value);
  try {
    await api('/me/notify', { method: 'PUT', body: { notify } });
    state.me.notify = notify;
  } catch (err) {
    showResult('#push-result', err.message, false);
    loadProfile();
  }
});

$('#password-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = e.target;
  try {
    await api('/me/password', { method: 'POST', body: { current: f.current.value, password: f.password.value } });
    if (state.me.mustChange) return location.reload();
    syncPush().catch(() => {});
    f.reset();
    showResult('#password-result', 'Password cambiata. Gli altri dispositivi sono stati scollegati.', true);
  } catch (err) {
    showResult('#password-result', err.message, false);
  }
});

// uscendo, questo dispositivo smette di ricevere le notifiche dell'utente
$('#logout-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    const sub = await currentSubscription();
    if (sub) {
      await api('/me/push', { method: 'DELETE', body: { endpoint: sub.endpoint } }).catch(() => {});
      await sub.unsubscribe();
    }
  } catch { /* si esce comunque */ }
  e.target.submit();
});

// ---- Avvio -----------------------------------------------------------------

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('/sw.js').catch(() => {});
}

// aggiorna subito quando l'app torna in primo piano (es. riaperta dal telefono)
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && state.day && !$('#res-dialog').open) loadDay().catch(() => {});
});

// apertura da una notifica: ?giorno=AAAA-MM-GG&id=n oppure ?scheda=inbox
async function openFromUrl(search) {
  const q = new URLSearchParams(search);
  if (q.get('scheda') === 'inbox') return showTab('inbox');
  const day = q.get('giorno');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day || '')) return;
  if ($('#res-dialog').open) return; // non perdere una modifica in corso
  state.day = day;
  showTab('day');
  await loadDay();
  const r = lastList.find((x) => x.id === Number(q.get('id')));
  if (r) openReservation(r);
}

navigator.serviceWorker?.addEventListener('message', (e) => {
  if (state.me?.mustChange || !state.day) return;
  if (e.data?.type === 'apri') openFromUrl(new URL(e.data.url, location.origin).search).catch(() => {});
  if (e.data?.type === 'aggiorna') {
    if (!$('#res-dialog').open && !$('#tab-day').hidden) loadDay().catch(() => {});
    refreshInboxCount().catch(() => {});
  }
});

(async () => {
  state.me = await api('/me');
  $('#me-name').textContent = state.me.name;
  if (state.me.mustChange) {
    $('nav').hidden = true;
    for (const s of ['#push-box', '#notify-box']) $(s).hidden = true;
    $('#must-change').hidden = false;
    $('#tab-day').hidden = true;
    $('#tab-profile').hidden = false;
    return;
  }
  document.querySelectorAll('[data-admin]').forEach((x) => { x.hidden = state.me.role !== 'admin'; });

  const cfg = await api('/config');
  state.today = cfg.today;
  state.day = cfg.today;
  await loadDay();
  refreshInboxCount();
  if (location.search) {
    const search = location.search;
    history.replaceState(null, '', '/');
    openFromUrl(search).catch(() => {});
  }
  syncPush().catch(() => {});
  // aggiorna ogni 30 secondi per vedere le prenotazioni arrivate dal gruppo
  setInterval(() => {
    if (!$('#res-dialog').open && !$('#tab-day').hidden) loadDay().catch(() => {});
    refreshInboxCount().catch(() => {});
  }, 30000);
})().catch((e) => console.error(e));
