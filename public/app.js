// Dashboard front-end (plain JavaScript, no build step needed).
const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmtTime = (iso) => (iso ? new Date(iso).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '');

let token = sessionStorage.getItem('token') || '';
let state = null;
let view = 'dashboard';
let selectedContacts = new Set();
let importRows = [];
let openChatId = null;

// ---------- API ----------
async function api(path, opts = {}) {
  const headers = { 'x-token': token };
  let body = opts.body;
  if (body && !(body instanceof FormData)) { headers['Content-Type'] = 'application/json'; body = JSON.stringify(body); }
  const res = await fetch('/api' + path, { method: opts.method || (body ? 'POST' : 'GET'), headers, body });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && path !== '/login') { showLogin(); throw new Error('Please log in'); }
  if (!res.ok) throw new Error(data.error || 'Request failed');
  return data;
}

function toast(msg, bad = false) {
  const t = $('#toast');
  t.textContent = msg;
  t.className = 'toast' + (bad ? ' bad' : '');
  clearTimeout(t._t);
  t._t = setTimeout(() => t.classList.add('hidden'), 3500);
}

async function run(btn, fn) {
  if (btn) btn.disabled = true;
  try { return await fn(); } catch (e) { toast(e.message, true); } finally { if (btn) btn.disabled = false; }
}

// ---------- login ----------
function showLogin() {
  $('#login').classList.remove('hidden');
  $('#app').classList.add('hidden');
}
$('#loginForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    const r = await fetch('/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: $('#loginPass').value }) });
    const d = await r.json();
    if (!r.ok) throw new Error(d.error);
    token = d.token;
    sessionStorage.setItem('token', token);
    boot();
  } catch (err) { $('#loginErr').textContent = err.message; }
});

async function boot() {
  try { await refreshState(); } catch (_) { return showLogin(); }
  $('#login').classList.add('hidden');
  $('#app').classList.remove('hidden');
  show(view);
  setInterval(() => refreshState().catch(() => {}), 2000);
}

async function refreshState() {
  state = await api('/state');
  $('#dryRunTag').classList.toggle('hidden', !state.dryRun);
  const b = $('#unreadBadge');
  b.textContent = state.unread;
  b.classList.toggle('hidden', !state.unread);
  if (view === 'dashboard') renderDashboardLive();
  if (view === 'accounts') renderAccountsLive();
  if (view === 'inbox') refreshInbox();
}

// ---------- navigation ----------
$('#nav').addEventListener('click', (e) => {
  const a = e.target.closest('a[data-view]');
  if (a) show(a.dataset.view);
});
function show(v) {
  view = v;
  $$('#nav a').forEach((a) => a.classList.toggle('active', a.dataset.view === v));
  ({ dashboard, accounts, contacts, send, inbox, catalog, settings })[v]();
}

// =====================================================================
// DASHBOARD
// =====================================================================
function dashboard() {
  $('#main').innerHTML = `
    <h1>Dashboard</h1><p class="muted">Live status of your accounts and sending queue.</p>
    <div id="dashLive"></div>
    <div class="card"><h3>Recent activity</h3><div id="dashLog" class="muted">Loading…</div></div>`;
  renderDashboardLive();
  api('/log').then((log) => {
    $('#dashLog').innerHTML = log.length ? `<table>${log.slice(0, 25).map((l) => `<tr><td class="muted" style="width:150px">${fmtTime(l.at)}</td><td><span class="pill">${esc(l.type)}</span></td><td>${esc(l.text)}</td></tr>`).join('')}</table>` : 'Nothing yet.';
  }).catch(() => {});
}

function renderDashboardLive() {
  const el = $('#dashLive');
  if (!el || !state) return;
  const q = state.queue;
  const waReady = state.waAccounts.filter((a) => a.status === 'ready').length;
  const warnings = [];
  if (!state.aiAvailable) warnings.push('AI is off: add GEMINI_API_KEY to the .env file to enable AI writing and auto-replies.');
  if (!state.notifyConfigured) warnings.push('Phone notifications are off: add NTFY_TOPIC to the .env file and subscribe in the ntfy app.');
  el.innerHTML = `
    ${warnings.map((w) => `<div class="help" style="margin-bottom:10px">${esc(w)}</div>`).join('')}
    <div class="grid g3">
      <div class="card"><div class="muted">WhatsApp ready</div><div class="stat">${waReady} / ${state.waAccounts.length}</div></div>
      <div class="card"><div class="muted">Email accounts</div><div class="stat">${state.emailAccounts.length}</div></div>
      <div class="card"><div class="muted">Unread messages</div><div class="stat">${state.unread}</div></div>
      <div class="card"><div class="muted">Sending window</div><div class="stat" style="font-size:18px">${q.inWorkingHours ? '🟢 Open' : '🔴 Closed (outside working hours)'}</div><div class="muted">${esc(q.timezone)}</div></div>
    </div>
    <div class="card"><h3>Sending queue per account</h3>
      ${q.accounts.length ? `<table><tr><th>Account</th><th>Type</th><th>Sent today</th><th>Next message in</th></tr>
      ${q.accounts.map((a) => `<tr><td>${esc(a.label)}</td><td><span class="pill ${a.type}">${a.type}</span></td>
        <td>${a.sentToday} / ${a.limit} <div class="progress" style="width:120px"><div style="width:${Math.min(100, (a.sentToday / (a.limit || 1)) * 100)}%"></div></div></td>
        <td>${a.sending ? 'sending…' : a.nextInSec ? fmtWait(a.nextInSec) : '—'}</td></tr>`).join('')}</table>` : '<p class="muted">Add an account first (Accounts page).</p>'}
    </div>`;
}
const fmtWait = (s) => (s >= 60 ? `${Math.floor(s / 60)} min ${s % 60} s` : `${s} s`);

// =====================================================================
// ACCOUNTS
// =====================================================================
async function accounts() {
  const presets = await api('/email/presets').catch(() => ({}));
  $('#main').innerHTML = `
    <h1>Accounts</h1><p class="muted">Connect up to 3–4 WhatsApp numbers and email accounts.</p>
    <div class="grid g2">
      <div>
        <div class="card"><h3>Add WhatsApp number</h3>
          <form id="waForm" class="row"><input name="label" placeholder="Name, e.g. Sales WhatsApp 1" required style="flex:1"><button class="btn primary">Add</button></form>
          <p class="muted" style="margin-bottom:0">After adding, click <b>Connect</b> and scan the QR code with WhatsApp on your phone (Settings → Linked devices).</p>
        </div>
        <div id="waList"></div>
      </div>
      <div>
        <div class="card"><h3>Add email account</h3>
          <form id="emForm" class="stack">
            <div class="row">
              <label style="flex:1">Provider<select name="provider">${Object.keys(presets).map((p) => `<option>${p}</option>`).join('')}<option value="custom">custom (other)</option></select></label>
              <label style="flex:1">Name shown to customers<input name="fromName" placeholder="Your Company Sales"></label>
            </div>
            <label>Email address<input name="email" type="email" required></label>
            <label>App password<input name="password" type="password" required></label>
            <div id="customFields" class="hidden stack">
              <div class="row"><label style="flex:2">SMTP server<input name="smtpHost"></label><label style="flex:1">Port<input name="smtpPort" value="465"></label></div>
              <div class="row"><label style="flex:2">IMAP server<input name="imapHost"></label><label style="flex:1">Port<input name="imapPort" value="993"></label></div>
            </div>
            <label class="inline"><input type="checkbox" name="receive" checked> Also receive new emails (inbox + auto-reply)</label>
            <button class="btn primary">Add email account</button>
            <div class="help">Gmail: turn on 2-Step Verification, then create an <b>App password</b> at myaccount.google.com → Security → App passwords. Use that, not your normal password.</div>
          </form>
        </div>
        <div id="emList"></div>
      </div>
    </div>`;

  $('#waForm').onsubmit = (e) => {
    e.preventDefault();
    run(e.submitter, async () => {
      await api('/wa', { body: { label: e.target.label.value } });
      e.target.reset();
      await refreshState();
    });
  };
  const prov = $('#emForm [name=provider]');
  prov.onchange = () => $('#customFields').classList.toggle('hidden', prov.value !== 'custom');
  $('#emForm').onsubmit = (e) => {
    e.preventDefault();
    const f = e.target;
    const body = { provider: f.provider.value, fromName: f.fromName.value, email: f.email.value, password: f.password.value, receive: f.receive.checked, label: f.email.value };
    if (f.provider.value === 'custom') {
      const sp = Number(f.smtpPort.value) || 465;
      body.smtp = { host: f.smtpHost.value, port: sp, secure: sp === 465 };
      body.imap = { host: f.imapHost.value, port: Number(f.imapPort.value) || 993, secure: true };
    }
    run(e.submitter, async () => {
      const acc = await api('/email', { body });
      f.reset();
      toast('Email account added. Testing connection…');
      await api(`/email/${acc.id}/test`, { method: 'POST' }).then(() => toast('Email connection works ✔')).catch((err) => toast('Connection test failed: ' + err.message, true));
      await refreshState();
    });
  };
  renderAccountsLive();
}

function renderAccountsLive() {
  if (!state || !$('#waList')) return;
  $('#waList').innerHTML = state.waAccounts.map((a) => `
    <div class="card">
      <div class="row between"><div><b>${esc(a.label)}</b> <span class="pill ${a.status}">${a.status}</span>
        <div class="muted">${a.phone ? '+' + esc(a.phone) : ''} ${a.name ? '· ' + esc(a.name) : ''}</div></div>
        <div class="row">
          ${['idle', 'disconnected', 'error'].includes(a.status) ? `<button class="btn primary small" data-wa="connect" data-id="${a.id}">Connect</button>` : ''}
          ${a.status === 'ready' ? `<button class="btn small" data-wa="disconnect" data-id="${a.id}">Disconnect</button>` : ''}
          <button class="btn small" data-wa="logout" data-id="${a.id}" title="Log out and forget this login">Log out</button>
          <button class="btn small danger" data-wa="delete" data-id="${a.id}">Delete</button>
        </div></div>
      ${a.status === 'starting' ? `<p class="muted">Starting WhatsApp… usually 30–60 seconds (waited ${a.waitingSec} s)</p>` : ''}
      ${a.status === 'qr' && a.qr ? `<div class="qr-box"><img src="${a.qr}" alt="QR code"><p>Open WhatsApp on your phone → <b>Linked devices</b> → <b>Link a device</b> and scan.</p></div>` : ''}
      ${a.status === 'authenticated' ? '<p class="muted">Scanned ✔ Loading chats…</p>' : ''}
      ${a.error ? `<p class="err">${esc(a.error)}</p>` : ''}
    </div>`).join('') || '<p class="muted">No WhatsApp numbers yet.</p>';

  $('#emList').innerHTML = state.emailAccounts.map((a) => `
    <div class="card row between">
      <div><b>${esc(a.email)}</b> <span class="pill ${a.status}">${esc(a.status)}</span><div class="muted">${esc(a.provider)} ${a.error ? '· <span class="err">' + esc(a.error) + '</span>' : ''}</div></div>
      <div class="row"><button class="btn small" data-em="test" data-id="${a.id}">Test</button><button class="btn small danger" data-em="delete" data-id="${a.id}">Delete</button></div>
    </div>`).join('') || '<p class="muted">No email accounts yet.</p>';
}

document.addEventListener('click', (e) => {
  const b = e.target.closest('[data-wa],[data-em]');
  if (!b) return;
  const id = b.dataset.id;
  if (b.dataset.wa) {
    const act = b.dataset.wa;
    if (act === 'delete' && !confirm('Delete this WhatsApp account from the app?')) return;
    if (act === 'logout' && !confirm('Log out? You will need to scan the QR code again.')) return;
    run(b, async () => {
      await api(act === 'delete' ? `/wa/${id}` : `/wa/${id}/${act}`, { method: act === 'delete' ? 'DELETE' : 'POST' });
      await refreshState();
    });
  } else {
    const act = b.dataset.em;
    if (act === 'delete' && !confirm('Delete this email account from the app?')) return;
    run(b, async () => {
      if (act === 'test') { await api(`/email/${id}/test`, { method: 'POST' }); toast('Email connection works ✔'); }
      else { await api(`/email/${id}`, { method: 'DELETE' }); await refreshState(); }
    });
  }
});

// =====================================================================
// CONTACTS (+ import)
// =====================================================================
async function contacts() {
  $('#main').innerHTML = `
    <h1>Contacts</h1><p class="muted">Import names, WhatsApp numbers and emails from Excel, CSV, Word (.docx), PDF or text files.</p>
    <div class="card"><h3>1. Import from a file</h3>
      <form id="impForm" class="row">
        <input type="file" name="file" accept=".xlsx,.xls,.csv,.ods,.docx,.pdf,.txt" required style="flex:2">
        <label style="flex:1">Default country for numbers without +<input name="country" placeholder="BD" maxlength="2"></label>
        <label class="inline"><input type="checkbox" name="useAI"> Use AI for messy Word/PDF files</label>
        <button class="btn primary">Read file</button>
      </form>
      <div id="impPreview"></div>
    </div>
    <div class="card"><h3>Add one contact</h3>
      <form id="addForm" class="row">
        <input name="name" placeholder="Name" style="flex:1"><input name="company" placeholder="Company" style="flex:1">
        <input name="phone" placeholder="WhatsApp e.g. +8801712345678" style="flex:1"><input name="email" placeholder="Email" style="flex:1">
        <button class="btn">Add</button>
      </form>
    </div>
    <div class="card">
      <div class="row between"><h3>All contacts <span id="ctCount" class="muted"></span></h3>
        <div class="row"><input id="ctSearch" placeholder="Search…" style="width:200px">
          <button id="ctSend" class="btn primary small">Send to selected</button>
          <button id="ctDel" class="btn danger small">Delete selected</button></div></div>
      <div id="ctTable" class="table-wrap"></div>
    </div>`;

  $('#impForm').onsubmit = (e) => {
    e.preventDefault();
    const f = e.target;
    const fd = new FormData();
    fd.append('file', f.file.files[0]);
    fd.append('useAI', f.useAI.checked);
    if (f.country.value) fd.append('country', f.country.value.toUpperCase());
    run(e.submitter, async () => {
      $('#impPreview').innerHTML = '<p class="muted">Reading file…</p>';
      const r = await api('/import/preview', { body: fd });
      importRows = r.contacts;
      renderImportPreview(r);
    });
  };
  $('#addForm').onsubmit = (e) => {
    e.preventDefault();
    const f = e.target;
    run(e.submitter, async () => {
      const r = await api('/contacts', { body: { name: f.name.value, company: f.company.value, phone: f.phone.value, email: f.email.value } });
      if (!r.added && !r.updated) throw new Error('Enter a valid phone number or email');
      f.reset();
      loadContacts();
    });
  };
  $('#ctSearch').oninput = () => loadContacts();
  $('#ctDel').onclick = (e) => {
    if (!selectedContacts.size || !confirm(`Delete ${selectedContacts.size} contacts?`)) return;
    run(e.target, async () => { await api('/contacts/delete', { body: { ids: [...selectedContacts] } }); selectedContacts.clear(); loadContacts(); });
  };
  $('#ctSend').onclick = () => {
    if (!selectedContacts.size) return toast('Select contacts first (tick the boxes)', true);
    show('send');
  };
  loadContacts();
}

function renderImportPreview(r) {
  const el = $('#impPreview');
  if (!importRows.length) {
    el.innerHTML = `<p class="err">No phone numbers or emails found in this file.</p>${r.warnings.map((w) => `<p class="muted">${esc(w)}</p>`).join('')}`;
    return;
  }
  el.innerHTML = `
    <h3 style="margin-top:14px">2. Check and fix before saving (${importRows.length} found, method: ${esc(r.method)})</h3>
    ${r.warnings.map((w) => `<p class="muted">⚠ ${esc(w)}</p>`).join('')}
    <div class="table-wrap"><table><tr><th><input type="checkbox" id="impAll" checked></th><th>Name</th><th>Company</th><th>WhatsApp</th><th>Email</th><th>Notes</th><th></th></tr>
    ${importRows.map((c, i) => `<tr data-i="${i}">
      <td><input type="checkbox" class="impChk" checked></td>
      <td><input data-k="name" value="${esc(c.name)}"></td><td><input data-k="company" value="${esc(c.company)}"></td>
      <td><input data-k="phone" value="${esc(c.phone)}"></td><td><input data-k="email" value="${esc(c.email)}"></td>
      <td><input data-k="notes" value="${esc(c.notes)}"></td>
      <td>${c.duplicate ? '<span class="pill">already saved</span>' : ''}</td></tr>`).join('')}
    </table></div>
    <div class="row" style="margin-top:10px"><button id="impSave" class="btn primary">3. Save selected contacts</button></div>`;
  $('#impAll').onchange = (e) => $$('.impChk').forEach((c) => (c.checked = e.target.checked));
  $('#impSave').onclick = (e) => {
    const rows = $$('#impPreview tr[data-i]').filter((tr) => $('.impChk', tr).checked).map((tr) => {
      const o = {};
      $$('input[data-k]', tr).forEach((inp) => (o[inp.dataset.k] = inp.value));
      return o;
    });
    run(e.target, async () => {
      const res = await api('/import/save', { body: { rows } });
      toast(`Saved: ${res.added} new, ${res.updated} updated`);
      $('#impPreview').innerHTML = '';
      loadContacts();
    });
  };
}

async function loadContacts() {
  const all = await api('/contacts');
  const q = ($('#ctSearch')?.value || '').toLowerCase();
  const list = all.filter((c) => !q || [c.name, c.company, c.phone, c.email, c.tags].join(' ').toLowerCase().includes(q));
  $('#ctCount').textContent = `(${all.length})`;
  $('#ctTable').innerHTML = `<table><tr><th><input type="checkbox" id="ctAll"></th><th>Name</th><th>Company</th><th>WhatsApp</th><th>Email</th><th>Source</th><th>Status</th></tr>
    ${list.map((c) => `<tr><td><input type="checkbox" class="ctChk" data-id="${c.id}" ${selectedContacts.has(c.id) ? 'checked' : ''}></td>
      <td>${esc(c.name)}</td><td>${esc(c.company)}</td><td>${esc(c.phone)}</td><td>${esc(c.email)}</td><td class="muted">${esc(c.source)}</td>
      <td>${c.optedOut ? '<span class="pill failed">unsubscribed</span>' : ''}</td></tr>`).join('')}</table>`;
  $('#ctAll').onchange = (e) => { $$('.ctChk').forEach((c) => { c.checked = e.target.checked; c.checked ? selectedContacts.add(c.dataset.id) : selectedContacts.delete(c.dataset.id); }); };
  $$('.ctChk').forEach((c) => (c.onchange = () => (c.checked ? selectedContacts.add(c.dataset.id) : selectedContacts.delete(c.dataset.id))));
}

// =====================================================================
// SEND (campaigns)
// =====================================================================
async function send() {
  const [allContacts, camps] = await Promise.all([api('/contacts'), api('/campaigns')]);
  const usable = allContacts.filter((c) => !c.optedOut);
  const preselected = selectedContacts.size ? usable.filter((c) => selectedContacts.has(c.id)) : [];
  $('#main').innerHTML = `
    <h1>Send messages</h1><p class="muted">Messages go out one by one with the delay, daily limit and working hours from Settings.</p>
    <div class="card"><h3>New campaign</h3>
      <form id="cpForm" class="stack">
        <div class="row">
          <label style="flex:2">Campaign name<input name="name" placeholder="e.g. November product launch"></label>
          <label style="flex:1">Send by<select name="channel"><option value="whatsapp">WhatsApp</option><option value="email">Email</option><option value="both">WhatsApp + Email</option></select></label>
        </div>
        <div class="row" id="accPick"></div>
        <div class="row">
          <label style="flex:1">Who to send to
            <select name="target">
              ${preselected.length ? `<option value="selected">Selected contacts (${preselected.length})</option>` : ''}
              <option value="all">All contacts (${usable.length})</option>
              <option value="tag">Contacts with tag / source…</option>
            </select></label>
          <label style="flex:1" id="tagBox" class="hidden">Tag or source contains<input name="tag" placeholder="e.g. import"></label>
        </div>
        <div class="card" style="background:#fafcfb">
          <h3>✨ Write with AI</h3>
          <div class="row"><input id="brief" placeholder="Describe the message, e.g. introduce our new LED lights, ask if they need a price list" style="flex:1"><button type="button" id="aiDraft" class="btn">Write it</button></div>
        </div>
        <label id="subjBox">Email subject<input name="subject" placeholder="Subject (email only)"></label>
        <label>Message (use {name} and {company} for personalisation)<textarea name="body" placeholder="Dear {name},&#10;&#10;…"></textarea></label>
        <div class="row">
          <button type="button" id="aiPolish" class="btn small">Make it professional (AI)</button>
          <label class="inline"><input type="checkbox" name="useAI"> AI personalises each message slightly (looks less like bulk, uses more AI calls)</label>
        </div>
        <div class="help" id="paceInfo"></div>
        <div class="row"><button class="btn primary" name="go" value="start">Create and start</button><button class="btn" name="go" value="draft">Save as draft</button></div>
      </form>
    </div>
    <div class="card"><h3>Campaigns</h3><div id="cpList"></div></div>
    <div id="cpDetail"></div>`;

  const f = $('#cpForm');
  const renderAccPick = () => {
    const ch = f.channel.value;
    $('#subjBox').classList.toggle('hidden', ch === 'whatsapp');
    const wa = ch !== 'email' ? `<div><div class="muted">WhatsApp numbers</div>${state.waAccounts.map((a) => `<label class="inline"><input type="checkbox" name="wa" value="${a.id}" ${a.status === 'ready' ? 'checked' : ''}> ${esc(a.label)} <span class="pill ${a.status}">${a.status}</span></label>`).join('') || '<span class="err">Add a WhatsApp number on the Accounts page</span>'}</div>` : '';
    const em = ch !== 'whatsapp' ? `<div><div class="muted">Email accounts</div>${state.emailAccounts.map((a) => `<label class="inline"><input type="checkbox" name="em" value="${a.id}" checked> ${esc(a.email)}</label>`).join('') || '<span class="err">Add an email account on the Accounts page</span>'}</div>` : '';
    $('#accPick').innerHTML = wa + em;
  };
  f.channel.onchange = renderAccPick;
  f.target.onchange = () => $('#tagBox').classList.toggle('hidden', f.target.value !== 'tag');
  renderAccPick();
  api('/settings').then((s) => {
    const p = s.sending;
    $('#paceInfo').innerHTML = `⏱ Each account sends one message every <b>${fmtWait(p.minDelaySec)} – ${fmtWait(p.maxDelaySec)}</b> (random), max <b>${p.dailyLimitWhatsApp}</b> WhatsApp / <b>${p.dailyLimitEmail}</b> emails per account per day, between <b>${p.workStart}–${p.workEnd}</b>. Change this in Settings.`;
  });

  $('#aiDraft').onclick = (e) => run(e.target, async () => {
    if (!$('#brief').value.trim()) throw new Error('Describe the message first');
    const ch = f.channel.value === 'email' ? 'email' : f.channel.value === 'both' ? 'email' : 'whatsapp';
    const r = await api('/ai/draft', { body: { brief: $('#brief').value, channel: ch } });
    f.body.value = r.body;
    if (r.subject) f.subject.value = r.subject;
  });
  $('#aiPolish').onclick = (e) => run(e.target, async () => {
    if (!f.body.value.trim()) throw new Error('Write a message first');
    const r = await api('/ai/polish', { body: { text: f.body.value, channel: f.channel.value === 'email' ? 'email' : 'whatsapp' } });
    f.body.value = r.text;
  });

  f.onsubmit = (e) => {
    e.preventDefault();
    let ids;
    if (f.target.value === 'selected') ids = preselected.map((c) => c.id);
    else if (f.target.value === 'tag') { const t = f.tag.value.toLowerCase(); ids = usable.filter((c) => `${c.tags} ${c.source}`.toLowerCase().includes(t)).map((c) => c.id); }
    else ids = usable.map((c) => c.id);
    const body = {
      name: f.name.value, channel: f.channel.value, subject: f.subject.value, body: f.body.value, useAI: f.useAI.checked,
      contactIds: ids, waAccountIds: $$('input[name=wa]:checked').map((x) => x.value), emailAccountIds: $$('input[name=em]:checked').map((x) => x.value),
    };
    run(e.submitter, async () => {
      const c = await api('/campaigns', { body });
      if (e.submitter.value === 'start') {
        await api(`/campaigns/${c.id}/start`, { method: 'POST' }).then(() => toast(`Started: ${c.total} messages queued`)).catch((err) => toast('Saved, but not started: ' + err.message, true));
      } else toast('Saved as draft');
      selectedContacts.clear();
      send();
    });
  };
  renderCampaigns(camps);
}

function renderCampaigns(camps) {
  $('#cpList').innerHTML = camps.length ? `<table><tr><th>Name</th><th>Channel</th><th>Status</th><th>Progress</th><th></th></tr>
    ${camps.map((c) => `<tr><td><a href="#" data-cp="view" data-id="${c.id}">${esc(c.name)}</a><div class="muted">${fmtTime(c.createdAt)}</div></td>
      <td><span class="pill ${c.channel}">${c.channel}</span></td><td><span class="pill ${c.status}">${c.status}</span></td>
      <td style="min-width:180px">${c.sent}/${c.total} sent ${c.failed ? `· <span class="err">${c.failed} failed</span>` : ''} ${c.skipped ? `· ${c.skipped} skipped` : ''}
        <div class="progress"><div style="width:${(c.sent / (c.total || 1)) * 100}%"></div></div></td>
      <td class="row">
        ${c.status === 'running' ? `<button class="btn small" data-cp="pause" data-id="${c.id}">Pause</button>` : ''}
        ${['draft', 'paused'].includes(c.status) ? `<button class="btn small primary" data-cp="start" data-id="${c.id}">Start</button>` : ''}
        ${c.failed ? `<button class="btn small" data-cp="retry" data-id="${c.id}">Retry failed</button>` : ''}
        <button class="btn small danger" data-cp="delete" data-id="${c.id}">Delete</button></td></tr>`).join('')}</table>` : '<p class="muted">No campaigns yet.</p>';
}

document.addEventListener('click', (e) => {
  const b = e.target.closest('[data-cp]');
  if (!b) return;
  e.preventDefault();
  const { cp, id } = b.dataset;
  if (cp === 'delete' && !confirm('Delete this campaign?')) return;
  run(b, async () => {
    if (cp === 'view') {
      const d = await api(`/campaigns/${id}`);
      $('#cpDetail').innerHTML = `<div class="card"><h3>${esc(d.name)}</h3>
        <pre style="white-space:pre-wrap;background:#fafcfb;padding:10px;border-radius:8px">${d.subject ? '<b>' + esc(d.subject) + '</b>\n\n' : ''}${esc(d.body)}</pre>
        <div class="table-wrap"><table><tr><th>Contact</th><th>Channel</th><th>Status</th><th>Sent</th><th>Error</th></tr>
        ${d.items.map((i) => `<tr><td>${esc(i.name || '')}<div class="muted">${esc(i.channel === 'whatsapp' ? i.phone : i.email)}</div></td><td>${i.channel}</td>
          <td><span class="pill ${i.status}">${i.status}</span></td><td>${fmtTime(i.sentAt)}</td><td class="err">${esc(i.error || '')}</td></tr>`).join('')}</table></div></div>`;
      $('#cpDetail').scrollIntoView({ behavior: 'smooth' });
      return;
    }
    if (cp === 'delete') await api(`/campaigns/${id}`, { method: 'DELETE' });
    else await api(`/campaigns/${id}/${cp}`, { method: 'POST' });
    renderCampaigns(await api('/campaigns'));
  });
});

// =====================================================================
// INBOX
// =====================================================================
function inbox() {
  $('#main').innerHTML = `
    <div class="inbox">
      <div class="chat-list" id="chatList"><p class="muted" style="padding:12px">Loading…</p></div>
      <div class="chat-view" id="chatView"><div style="margin:auto" class="muted">Select a conversation</div></div>
    </div>`;
  refreshInbox(true);
}

let lastChatSig = '';
async function refreshInbox(force = false) {
  if (!$('#chatList')) return;
  const chats = await api('/chats');
  const sig = JSON.stringify(chats.map((c) => [c.id, c.updatedAt, c.unread, c.aiPaused]));
  if (sig === lastChatSig && !force) return;
  lastChatSig = sig;
  const label = (c) => {
    const list = c.channel === 'whatsapp' ? state.waAccounts : state.emailAccounts;
    const a = list.find((x) => x.id === c.accountId);
    return a ? a.label : '';
  };
  $('#chatList').innerHTML = chats.map((c) => `
    <div class="chat-item ${c.id === openChatId ? 'active' : ''}" data-chat="${c.id}">
      <div class="row between"><b>${esc(c.name || c.address)}</b>${c.unread ? `<span class="badge">${c.unread}</span>` : ''}</div>
      <div class="row"><span class="pill ${c.channel}">${c.channel}</span><span class="muted" style="font-size:11px">${esc(label(c))} · ${fmtTime(c.updatedAt)}</span></div>
      <div class="last">${c.last ? (c.last.dir === 'out' ? '↩ ' : '') + esc(c.last.text) : ''}</div>
    </div>`).join('') || '<p class="muted" style="padding:12px">No conversations yet. Incoming WhatsApp messages and emails will appear here.</p>';
  if (openChatId) openChat(openChatId, true);
}

document.addEventListener('click', (e) => {
  const item = e.target.closest('[data-chat]');
  if (item) { openChatId = item.dataset.chat; $$('.chat-item').forEach((x) => x.classList.toggle('active', x === item)); openChat(openChatId); }
});

async function openChat(id, keepDraft = false) {
  const c = await api(`/chats/${id}`);
  const draft = keepDraft && $('#replyText') ? $('#replyText').value : '';
  const polishChecked = keepDraft && $('#polish') ? $('#polish').checked : false;
  $('#chatView').innerHTML = `
    <div class="chat-head row between">
      <div><b>${esc(c.name || c.address)}</b> <span class="pill ${c.channel}">${c.channel}</span><div class="muted">${esc(c.channel === 'whatsapp' ? '+' + c.address : c.address)}</div></div>
      <label class="inline"><input type="checkbox" id="aiToggle" ${c.aiPaused ? '' : 'checked'}> AI auto-reply for this chat</label>
    </div>
    <div class="messages" id="msgs">${c.messages.map((m) => `
      <div class="msg ${m.dir}">${m.subject ? `<div class="subj">${esc(m.subject)}</div>` : ''}${esc(m.text)}
        <div class="meta">${m.auto ? '🤖 auto · ' : ''}${fmtTime(m.at)}</div></div>`).join('')}</div>
    <div class="composer">
      <textarea id="replyText" placeholder="Type a reply…">${esc(draft)}</textarea>
      <div class="row between">
        <div class="row"><button id="suggestBtn" class="btn small">✨ Suggest reply (AI)</button>
          <label class="inline"><input type="checkbox" id="polish" ${polishChecked ? 'checked' : ''}> Make professional before sending</label></div>
        <button id="sendBtn" class="btn primary">Send</button>
      </div>
    </div>`;
  const msgs = $('#msgs');
  msgs.scrollTop = msgs.scrollHeight;
  $('#aiToggle').onchange = (e) => api(`/chats/${id}/ai`, { body: { paused: !e.target.checked } }).catch((err) => toast(err.message, true));
  $('#suggestBtn').onclick = (e) => run(e.target, async () => {
    const r = await api(`/chats/${id}/suggest`, { method: 'POST' });
    $('#replyText').value = r.reply;
    if (r.escalate) toast('AI suggests a person handles this: ' + (r.reason || ''), true);
  });
  $('#sendBtn').onclick = (e) => run(e.target, async () => {
    const text = $('#replyText').value.trim();
    if (!text) return;
    await api(`/chats/${id}/send`, { body: { text, polish: $('#polish').checked } });
    $('#replyText').value = '';
    openChat(id);
  });
}

// =====================================================================
// CATALOG
// =====================================================================
async function catalog() {
  $('#main').innerHTML = `
    <h1>Product catalog</h1><p class="muted">The AI only recommends products from this list when replying to customers.</p>
    <div class="grid g2">
      <div class="card"><h3>Add product</h3>
        <form id="pForm" class="stack">
          <div class="row"><label style="flex:2">Name<input name="name" required></label><label style="flex:1">SKU / model<input name="sku"></label><label style="flex:1">Price<input name="price" placeholder="e.g. $12 / pc"></label></div>
          <label>Description (features, sizes, MOQ, use cases)<textarea name="description" style="min-height:70px"></textarea></label>
          <label>Tags / category<input name="tags" placeholder="e.g. lighting, outdoor"></label>
          <button class="btn primary">Add product</button>
        </form></div>
      <div class="card"><h3>Import from Excel / CSV</h3>
        <form id="pImp" class="stack"><input type="file" name="file" accept=".xlsx,.xls,.csv" required>
          <p class="muted">Columns detected automatically: Name/Product, SKU/Model, Price, Description, Category/Tags.</p>
          <button class="btn">Import</button></form></div>
    </div>
    <div class="card"><div id="pTable" class="table-wrap"></div></div>`;
  $('#pForm').onsubmit = (e) => {
    e.preventDefault();
    const f = e.target;
    run(e.submitter, async () => {
      await api('/catalog', { body: Object.fromEntries(new FormData(f)) });
      f.reset();
      loadCatalog();
    });
  };
  $('#pImp').onsubmit = (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    run(e.submitter, async () => { const r = await api('/catalog/import', { body: fd }); toast(`${r.added} products imported`); loadCatalog(); });
  };
  loadCatalog();
}

async function loadCatalog() {
  const items = await api('/catalog');
  $('#pTable').innerHTML = items.length ? `<table><tr><th>Name</th><th>SKU</th><th>Price</th><th>Description</th><th>Tags</th><th></th></tr>
    ${items.map((p) => `<tr><td><b>${esc(p.name)}</b></td><td>${esc(p.sku)}</td><td>${esc(p.price)}</td><td class="muted">${esc(p.description)}</td><td>${esc(p.tags)}</td>
      <td><button class="btn small danger" data-pdel="${p.id}">Delete</button></td></tr>`).join('')}</table>` : '<p class="muted" style="padding:12px">No products yet.</p>';
  $$('[data-pdel]').forEach((b) => (b.onclick = () => run(b, async () => { await api(`/catalog/${b.dataset.pdel}`, { method: 'DELETE' }); loadCatalog(); })));
}

// =====================================================================
// SETTINGS
// =====================================================================
async function settings() {
  const s = await api('/settings');
  const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  $('#main').innerHTML = `
    <h1>Settings</h1>
    <form id="setForm">
      <div class="card"><h3>Company profile (used by the AI)</h3>
        <div class="stack">
          <div class="row"><label style="flex:1">Company name<input name="c_name" value="${esc(s.company.name)}"></label>
            <label style="flex:1">Website<input name="c_website" value="${esc(s.company.website)}"></label>
            <label style="flex:1">Main language<input name="c_language" value="${esc(s.company.language)}"></label></div>
          <label>About the company (what you sell, who you serve, MOQ, shipping, payment terms…)<textarea name="c_about">${esc(s.company.about)}</textarea></label>
          <label>Email signature<textarea name="c_signature" style="min-height:70px">${esc(s.company.signature)}</textarea></label>
        </div></div>

      <div class="card"><h3>⏱ Sending speed (per account)</h3>
        <div class="row preset-row" style="margin-bottom:10px"><span class="muted">Quick choice:</span>
          <button type="button" class="btn" data-preset="5,10">5–10 sec</button>
          <button type="button" class="btn" data-preset="30,60">30–60 sec</button>
          <button type="button" class="btn" data-preset="90,150">~2 min (recommended)</button>
          <button type="button" class="btn" data-preset="240,360">~5 min</button>
          <button type="button" class="btn" data-preset="540,660">~10 min</button></div>
        <div class="row">
          <label style="flex:1">Minimum wait (seconds)<input type="number" min="1" name="s_min" value="${s.sending.minDelaySec}"></label>
          <label style="flex:1">Maximum wait (seconds)<input type="number" min="1" name="s_max" value="${s.sending.maxDelaySec}"></label>
          <label style="flex:1">WhatsApp limit per number per day<input type="number" min="0" name="s_lwa" value="${s.sending.dailyLimitWhatsApp}"></label>
          <label style="flex:1">Email limit per account per day<input type="number" min="0" name="s_lem" value="${s.sending.dailyLimitEmail}"></label>
        </div>
        <div class="row" style="margin-top:10px">
          <label style="flex:1">Start time<input type="time" name="s_start" value="${esc(s.sending.workStart)}"></label>
          <label style="flex:1">End time<input type="time" name="s_end" value="${esc(s.sending.workEnd)}"></label>
          <label style="flex:2">Time zone (empty = this computer)<input name="s_tz" value="${esc(s.sending.timezone)}" placeholder="e.g. Asia/Dhaka, Asia/Shanghai, Asia/Dubai"></label>
        </div>
        <div class="row" style="margin-top:10px"><span class="muted">Send on:</span>${days.map((d, i) => `<label class="inline"><input type="checkbox" name="s_day" value="${i}" ${s.sending.workDays.includes(i) ? 'checked' : ''}> ${d}</label>`).join('')}</div>
        <div class="help" style="margin-top:10px">A random wait between the minimum and maximum looks more human than an exact timer. For WhatsApp, ~2 minutes and 20–50 messages per number per day is a safer start; increase slowly over a few weeks.</div>
      </div>

      <div class="card"><h3>🤖 Auto-reply</h3>
        <label class="inline"><input type="checkbox" name="a_on" ${s.autoReply.enabled ? 'checked' : ''}> Reply to customers automatically with AI (suggests products from the catalog)</label>
        <div class="row" style="margin-top:10px">
          <label style="flex:1">Wait before replying – min (sec)<input type="number" min="1" name="a_min" value="${s.autoReply.delayMinSec}"></label>
          <label style="flex:1">max (sec)<input type="number" min="1" name="a_max" value="${s.autoReply.delayMaxSec}"></label>
          <label style="flex:1">Max auto-replies per chat per hour<input type="number" min="1" name="a_cap" value="${s.autoReply.maxPerChatPerHour}"></label>
        </div>
        <p class="muted">When the AI is unsure (complaints, refunds, custom quotes), it sends a polite holding reply, stops auto-replying in that chat and notifies your phone.</p>
      </div>

      <div class="card"><h3>📱 Phone notifications</h3>
        <label class="inline"><input type="checkbox" name="n_all" ${s.notifications.onEveryMessage ? 'checked' : ''}> Notify me for every new message (if off: only when a person is needed)</label>
        <div class="row" style="margin-top:10px"><button type="button" id="testNotify" class="btn">Send test notification</button></div>
        <div class="help" style="margin-top:10px">Install the free <b>ntfy</b> app on your phone, tap “+”, and subscribe to the same topic name you put in <code>NTFY_TOPIC</code> in the .env file.</div>
      </div>
      <button class="btn primary">Save settings</button>
    </form>`;

  $$('[data-preset]').forEach((b) => (b.onclick = () => { const [a, c] = b.dataset.preset.split(','); $('[name=s_min]').value = a; $('[name=s_max]').value = c; }));
  $('#testNotify').onclick = (e) => run(e.target, async () => { await api('/notify/test', { method: 'POST' }); toast('Sent – check your phone'); });
  $('#setForm').onsubmit = (e) => {
    e.preventDefault();
    const f = e.target;
    const min = Number(f.s_min.value);
    const max = Number(f.s_max.value);
    if (max < min) return toast('Maximum wait must be bigger than minimum', true);
    const body = {
      company: { name: f.c_name.value, website: f.c_website.value, language: f.c_language.value, about: f.c_about.value, signature: f.c_signature.value },
      sending: { minDelaySec: min, maxDelaySec: max, dailyLimitWhatsApp: Number(f.s_lwa.value), dailyLimitEmail: Number(f.s_lem.value),
        workStart: f.s_start.value, workEnd: f.s_end.value, timezone: f.s_tz.value.trim(), workDays: $$('[name=s_day]:checked').map((x) => Number(x.value)) },
      autoReply: { enabled: f.a_on.checked, delayMinSec: Number(f.a_min.value), delayMaxSec: Number(f.a_max.value), maxPerChatPerHour: Number(f.a_cap.value) },
      notifications: { onEveryMessage: f.n_all.checked },
    };
    run(e.submitter, async () => { await api('/settings', { method: 'PUT', body }); toast('Settings saved ✔'); });
  };
}

// start
if (token) boot(); else showLogin();
