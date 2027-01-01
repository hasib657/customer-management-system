// Sending engine: random delay between messages, daily limits, working hours, multiple accounts.
const db = require('./db');
const wa = require('./whatsapp');
const email = require('./email');
const ai = require('./ai');
const notify = require('./notify');

const nextAt = new Map();   // accountId -> timestamp when this account may send again
const busy = new Set();     // accountIds currently sending
let timer = null;

// ---------- time helpers ----------
function tz() {
  return db.get().settings.sending.timezone || Intl.DateTimeFormat().resolvedOptions().timeZone;
}

function localParts(date = new Date()) {
  const f = new Intl.DateTimeFormat('en-GB', {
    timeZone: tz(), year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', weekday: 'short', hour12: false,
  });
  const p = Object.fromEntries(f.formatToParts(date).map((x) => [x.type, x.value]));
  const days = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
  return {
    dateKey: `${p.year}-${p.month}-${p.day}`,
    minutes: (Number(p.hour) % 24) * 60 + Number(p.minute),
    weekday: days[p.weekday],
  };
}

function toMinutes(hhmm) {
  const [h, m] = String(hhmm || '00:00').split(':').map(Number);
  return h * 60 + (m || 0);
}

function inWorkingHours() {
  const s = db.get().settings.sending;
  const now = localParts();
  if (Array.isArray(s.workDays) && s.workDays.length && !s.workDays.includes(now.weekday)) return false;
  const start = toMinutes(s.workStart);
  const end = toMinutes(s.workEnd);
  if (start === end) return true; // same value = all day
  return start < end ? now.minutes >= start && now.minutes < end : now.minutes >= start || now.minutes < end;
}

function randomDelayMs() {
  const s = db.get().settings.sending;
  const min = Math.max(1, Number(s.minDelaySec) || 1);
  const max = Math.max(min, Number(s.maxDelaySec) || min);
  return Math.round((min + Math.random() * (max - min)) * 1000);
}

// ---------- daily counters ----------
function sentToday(accountId) {
  const day = db.get().counters[localParts().dateKey] || {};
  return day[accountId] || 0;
}

function countSend(accountId) {
  const d = db.get();
  const key = localParts().dateKey;
  d.counters[key] = d.counters[key] || {};
  d.counters[key][accountId] = (d.counters[key][accountId] || 0) + 1;
  // keep only the last 30 days
  const keys = Object.keys(d.counters).sort();
  while (keys.length > 30) delete d.counters[keys.shift()];
  db.save();
}

function dailyLimit(type) {
  const s = db.get().settings.sending;
  return type === 'whatsapp' ? Number(s.dailyLimitWhatsApp) || 0 : Number(s.dailyLimitEmail) || 0;
}

// ---------- campaigns ----------
function create(body) {
  const d = db.get();
  const channel = body.channel || 'whatsapp';
  const contactIds = Array.isArray(body.contactIds) ? body.contactIds : [];
  const items = [];
  for (const cid of contactIds) {
    const c = d.contacts.find((x) => x.id === cid);
    if (!c || c.optedOut) continue;
    if ((channel === 'whatsapp' || channel === 'both') && c.phone) items.push(newItem(cid, 'whatsapp'));
    if ((channel === 'email' || channel === 'both') && c.email) items.push(newItem(cid, 'email'));
  }
  if (!items.length) throw new Error('No contacts with a matching phone number / email were selected');
  if ((channel !== 'email') && !(body.waAccountIds || []).length) throw new Error('Choose at least one WhatsApp account');
  if ((channel !== 'whatsapp') && !(body.emailAccountIds || []).length) throw new Error('Choose at least one email account');
  const camp = {
    id: db.id('cp_'),
    name: body.name || 'Campaign ' + new Date().toLocaleDateString(),
    channel,
    waAccountIds: body.waAccountIds || [],
    emailAccountIds: body.emailAccountIds || [],
    subject: body.subject || '',
    body: body.body || '',
    useAI: !!body.useAI,
    addUnsubscribe: body.addUnsubscribe !== false,
    status: 'draft',
    items,
    createdAt: new Date().toISOString(),
  };
  if (!camp.body.trim()) throw new Error('Message text is empty');
  d.campaigns.unshift(camp);
  db.save();
  return summary(camp);
}

function newItem(contactId, channel) {
  return { id: db.id('it_'), contactId, channel, status: 'pending', attempts: 0, accountId: null, sentAt: null, error: null };
}

function summary(c) {
  const count = (s) => c.items.filter((i) => i.status === s).length;
  return {
    id: c.id, name: c.name, channel: c.channel, status: c.status, useAI: c.useAI,
    subject: c.subject, body: c.body, waAccountIds: c.waAccountIds, emailAccountIds: c.emailAccountIds,
    total: c.items.length, pending: count('pending') + count('sending'), sent: count('sent'),
    failed: count('failed'), skipped: count('skipped'), createdAt: c.createdAt,
  };
}

function list() {
  return db.get().campaigns.map(summary);
}

function detail(id) {
  const c = db.get().campaigns.find((x) => x.id === id);
  if (!c) return null;
  const contacts = db.get().contacts;
  return {
    ...summary(c),
    items: c.items.map((i) => {
      const ct = contacts.find((x) => x.id === i.contactId) || {};
      return { ...i, name: ct.name, phone: ct.phone, email: ct.email };
    }),
  };
}

function setStatus(id, status) {
  const c = db.get().campaigns.find((x) => x.id === id);
  if (!c) throw new Error('Campaign not found');
  if (status === 'running') {
    const accs = [...c.waAccountIds, ...c.emailAccountIds];
    const anyReady = c.waAccountIds.some((a) => wa.isReady(a)) || c.emailAccountIds.some((a) => email.isReady(a));
    if (!anyReady) {
      const e = new Error('None of the selected accounts is logged in. Connect the WhatsApp number first.');
      e.code = 409;
      throw e;
    }
    // first message goes out after a short random wait, not instantly
    for (const a of accs) if (!nextAt.has(a)) nextAt.set(a, Date.now() + 3000 + Math.random() * 7000);
    c.items.forEach((i) => { if (i.status === 'sending') i.status = 'pending'; });
  }
  c.status = status;
  db.save();
  return summary(c);
}

function remove(id) {
  const d = db.get();
  d.campaigns = d.campaigns.filter((x) => x.id !== id);
  db.save();
}

function retryFailed(id) {
  const c = db.get().campaigns.find((x) => x.id === id);
  if (!c) throw new Error('Campaign not found');
  c.items.forEach((i) => { if (i.status === 'failed') { i.status = 'pending'; i.attempts = 0; i.error = null; } });
  if (c.status === 'done') c.status = 'paused';
  db.save();
  return summary(c);
}

// ---------- engine ----------
function accountReady(type, id) {
  return type === 'whatsapp' ? wa.isReady(id) : email.isReady(id);
}

function pickItem(type, accountId) {
  for (const c of db.get().campaigns) {
    if (c.status !== 'running') continue;
    const allowed = type === 'whatsapp' ? c.waAccountIds : c.emailAccountIds;
    if (!allowed.includes(accountId)) continue;
    const item = c.items.find((i) => i.status === 'pending' && i.channel === type);
    if (item) return { camp: c, item };
  }
  return null;
}

async function processOne(type, accountId, camp, item) {
  const d = db.get();
  const contact = d.contacts.find((x) => x.id === item.contactId);
  item.status = 'sending';
  item.accountId = accountId;
  item.attempts += 1;
  db.save();
  try {
    if (!contact || contact.optedOut) {
      item.status = 'skipped';
      item.error = contact ? 'Contact opted out' : 'Contact deleted';
      return;
    }
    const msg = await ai.personalize({ subject: camp.subject, body: camp.body, contact, channel: type, useAI: camp.useAI });
    if (type === 'whatsapp') {
      await wa.send(accountId, contact.phone, msg.text);
    } else {
      let text = msg.text;
      if (camp.addUnsubscribe) text += '\n\n—\nIf you prefer not to receive these emails, just reply "STOP".';
      await email.send(accountId, contact.email, msg.subject || camp.subject || 'Hello from ' + (d.settings.company.name || 'us'), text);
    }
    item.status = 'sent';
    item.sentAt = new Date().toISOString();
    item.error = null;
    countSend(accountId);
  } catch (e) {
    item.error = e.message;
    if (e.code === 409) item.status = 'pending';              // account offline: try again later
    else if (e.permanent || item.attempts >= 3) item.status = 'failed';
    else item.status = 'pending';
  } finally {
    nextAt.set(accountId, Date.now() + randomDelayMs());
    if (!camp.items.some((i) => i.status === 'pending' || i.status === 'sending') && camp.status === 'running') {
      camp.status = 'done';
      const s = summary(camp);
      db.addLog('campaign', `"${camp.name}" finished: ${s.sent} sent, ${s.failed} failed`);
      notify.push(`Campaign finished: ${camp.name}`, `${s.sent} sent, ${s.failed} failed, ${s.skipped} skipped`);
    }
    db.save();
  }
}

function tick() {
  if (!inWorkingHours()) return;
  const d = db.get();
  const accounts = [
    ...d.waAccounts.map((a) => ({ type: 'whatsapp', id: a.id })),
    ...d.emailAccounts.map((a) => ({ type: 'email', id: a.id })),
  ];
  const now = Date.now();
  for (const { type, id } of accounts) {
    if (busy.has(id)) continue;
    if ((nextAt.get(id) || 0) > now) continue;
    if (!accountReady(type, id)) continue;
    if (sentToday(id) >= dailyLimit(type)) continue;
    const job = pickItem(type, id);
    if (!job) continue;
    busy.add(id);
    processOne(type, id, job.camp, job.item)
      .catch((e) => console.error('send error', e))
      .finally(() => busy.delete(id));
  }
}

function status() {
  const d = db.get();
  const accounts = [
    ...d.waAccounts.map((a) => ({ type: 'whatsapp', id: a.id, label: a.label })),
    ...d.emailAccounts.map((a) => ({ type: 'email', id: a.id, label: a.label })),
  ];
  return {
    inWorkingHours: inWorkingHours(),
    timezone: tz(),
    accounts: accounts.map((a) => ({
      ...a,
      sentToday: sentToday(a.id),
      limit: dailyLimit(a.type),
      nextInSec: Math.max(0, Math.round(((nextAt.get(a.id) || 0) - Date.now()) / 1000)),
      sending: busy.has(a.id),
    })),
  };
}

function start() {
  if (!timer) timer = setInterval(tick, 2000);
}

module.exports = { create, list, detail, setStatus, remove, retryFailed, status, start, inWorkingHours, randomDelayMs, localParts };
