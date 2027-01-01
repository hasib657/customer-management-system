// WhatsApp account manager using whatsapp-web.js (one Chrome per number).
// States: idle -> starting -> qr -> authenticated -> ready -> disconnected / error
const path = require('path');
const fs = require('fs');
const QRCode = require('qrcode');
const db = require('./db');
const { bus, addMessage } = require('./chats');

let wweb = null;
function lib() {
  if (!wweb) wweb = require('whatsapp-web.js');
  return wweb;
}

const SESSION_DIR = path.join(db.DATA_DIR, 'sessions');
const DRY_RUN = String(process.env.DRY_RUN).toLowerCase() === 'true';

// live runtime info (not saved): { client, status, qr, startedAt, error }
const runtime = new Map();

function rt(id) {
  if (!runtime.has(id)) runtime.set(id, { client: null, status: 'idle', qr: null, startedAt: null, error: null });
  return runtime.get(id);
}

function setStatus(id, status, extra = {}) {
  const r = rt(id);
  r.status = status;
  Object.assign(r, extra);
  const acc = db.get().waAccounts.find((a) => a.id === id);
  if (acc) {
    acc.status = status;
    db.save();
  }
  bus.emit('wa-status', { id, status });
}

function list() {
  return db.get().waAccounts.map((a) => {
    const r = rt(a.id);
    return {
      ...a,
      status: r.status,
      qr: r.status === 'qr' ? r.qr : null,
      waitingSec: r.startedAt && ['starting', 'qr'].includes(r.status)
        ? Math.round((Date.now() - r.startedAt) / 1000) : 0,
      error: r.error,
    };
  });
}

function create(label) {
  const acc = { id: db.id('wa_'), label: label || 'WhatsApp', status: 'idle', phone: '', name: '', createdAt: new Date().toISOString() };
  db.get().waAccounts.push(acc);
  db.save();
  return acc;
}

async function connect(id) {
  const acc = db.get().waAccounts.find((a) => a.id === id);
  if (!acc) throw new Error('Account not found');
  const r = rt(id);
  if (r.client && ['starting', 'qr', 'authenticated', 'ready'].includes(r.status)) return;

  if (DRY_RUN) {
    // simulate a login so the rest of the app can be tested without WhatsApp
    setStatus(id, 'ready', { startedAt: Date.now(), error: null });
    acc.phone = acc.phone || '0000000000';
    acc.name = acc.name || 'Dry-run account';
    db.save();
    return;
  }

  const { Client, LocalAuth } = lib();
  setStatus(id, 'starting', { startedAt: Date.now(), error: null, qr: null });

  const puppeteer = {
    headless: String(process.env.SHOW_BROWSER).toLowerCase() !== 'true',
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage'],
  };
  if (process.env.CHROME_PATH) puppeteer.executablePath = process.env.CHROME_PATH;

  const client = new Client({
    authStrategy: new LocalAuth({ clientId: id, dataPath: SESSION_DIR }),
    puppeteer,
  });
  r.client = client;

  client.on('qr', async (qr) => {
    const url = await QRCode.toDataURL(qr, { margin: 1, width: 280 });
    setStatus(id, 'qr', { qr: url });
  });
  client.on('authenticated', () => setStatus(id, 'authenticated', { qr: null }));
  client.on('auth_failure', (m) => setStatus(id, 'error', { error: 'Login failed: ' + m }));
  client.on('ready', () => {
    const info = client.info || {};
    acc.phone = info.wid ? info.wid.user : acc.phone;
    acc.name = info.pushname || acc.name;
    db.save();
    setStatus(id, 'ready', { startedAt: null });
    db.addLog('wa', `${acc.label} (${acc.phone}) is ready`);
  });
  client.on('disconnected', (reason) => {
    setStatus(id, 'disconnected', { error: String(reason || '') });
    r.client = null;
    db.addLog('wa', `${acc.label} disconnected: ${reason}`);
  });
  client.on('message', async (msg) => {
    try {
      if (msg.fromMe) return;
      if (!msg.from || msg.from.endsWith('@g.us') || msg.from === 'status@broadcast') return; // skip groups/status
      if (msg.type && !['chat', 'image', 'document', 'video', 'audio', 'ptt'].includes(msg.type)) return;
      let name = '';
      try {
        const c = await msg.getContact();
        name = c.pushname || c.name || '';
      } catch (_) { /* ignore */ }
      // normal chats end with @c.us; some newer chats use a private "@lid" id, which we keep as-is
      const address = msg.from.endsWith('@c.us') ? msg.from.replace('@c.us', '') : msg.from;
      const text = msg.body || (msg.hasMedia ? `[${msg.type} received]` : '');
      const { chat } = addMessage({ channel: 'whatsapp', accountId: id, address, name, dir: 'in', text });
      bus.emit('incoming', { channel: 'whatsapp', accountId: id, chatId: chat.id, address, name, text });
    } catch (e) {
      console.error('WhatsApp message handler error', e);
    }
  });

  try {
    await client.initialize();
  } catch (e) {
    setStatus(id, 'error', { error: e.message });
    r.client = null;
  }
}

async function disconnect(id) {
  const r = rt(id);
  if (r.client) {
    try { await r.client.destroy(); } catch (_) { /* ignore */ }
  }
  r.client = null;
  setStatus(id, 'disconnected');
}

// Log out and delete the saved session (needs a new QR scan next time)
async function logout(id) {
  const r = rt(id);
  if (r.client) {
    try { await r.client.logout(); } catch (_) { /* ignore */ }
    try { await r.client.destroy(); } catch (_) { /* ignore */ }
  }
  r.client = null;
  fs.rmSync(path.join(SESSION_DIR, `session-${id}`), { recursive: true, force: true });
  setStatus(id, 'idle');
}

async function remove(id) {
  await logout(id).catch(() => {});
  const d = db.get();
  d.waAccounts = d.waAccounts.filter((a) => a.id !== id);
  runtime.delete(id);
  db.save();
}

function isReady(id) {
  return rt(id).status === 'ready';
}

// Turn a phone number like +8801712345678 into a WhatsApp chat id
async function resolveChatId(id, phone) {
  if (String(phone).includes('@')) return String(phone); // already a WhatsApp chat id
  const digits = String(phone).replace(/[^\d]/g, '');
  if (DRY_RUN) return digits + '@c.us';
  const client = rt(id).client;
  const res = await client.getNumberId(digits);
  return res ? res._serialized : null;
}

async function send(id, phone, text) {
  if (!isReady(id)) {
    const e = new Error('WhatsApp account is not logged in');
    e.code = 409;
    throw e;
  }
  const chatId = await resolveChatId(id, phone);
  if (!chatId) {
    const e = new Error('This number is not on WhatsApp');
    e.permanent = true;
    throw e;
  }
  if (DRY_RUN) {
    console.log(`[DRY RUN] WhatsApp ${id} -> ${chatId}: ${text.slice(0, 80)}`);
  } else {
    await rt(id).client.sendMessage(chatId, text);
  }
  const address = chatId.endsWith('@c.us') ? chatId.replace('@c.us', '') : chatId;
  return addMessage({ channel: 'whatsapp', accountId: id, address, dir: 'out', text });
}

// Reconnect saved accounts when the app starts (no QR needed if session exists)
async function restoreAll() {
  for (const acc of db.get().waAccounts) {
    const hasSession = fs.existsSync(path.join(SESSION_DIR, `session-${acc.id}`));
    if (hasSession || DRY_RUN) connect(acc.id).catch((e) => console.error(e));
    else setStatus(acc.id, 'idle');
  }
}

module.exports = { list, create, connect, disconnect, logout, remove, isReady, send, restoreAll };
