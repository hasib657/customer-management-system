// Local server: REST API + dashboard. Listens only on this computer (127.0.0.1).
require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const multer = require('multer');
const XLSX = require('xlsx');

const db = require('./db');
db.load();
const wa = require('./whatsapp');
const email = require('./email');
const ai = require('./ai');
const queue = require('./queue');
const importer = require('./importer');
const autoreply = require('./autoreply');
const notify = require('./notify');
const { chatList } = require('./chats');

const PORT = Number(process.env.PORT) || 3200;
const DRY_RUN = String(process.env.DRY_RUN).toLowerCase() === 'true';
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 25 * 1024 * 1024 } });
const app = express();
app.use(express.json({ limit: '5mb' }));
app.use(express.static(path.join(__dirname, '..', 'public')));

// ---------- login ----------
const tokens = new Set();
app.post('/api/login', (req, res) => {
  const expected = process.env.APP_PASSWORD || '';
  if (!expected) return res.status(500).json({ error: 'Set APP_PASSWORD in the .env file first' });
  const given = String(req.body.password || '');
  const ok = given.length === expected.length && crypto.timingSafeEqual(Buffer.from(given), Buffer.from(expected));
  if (!ok) return res.status(401).json({ error: 'Wrong password' });
  const t = crypto.randomBytes(24).toString('hex');
  tokens.add(t);
  res.json({ token: t });
});
app.use('/api', (req, res, next) => {
  if (tokens.has(req.get('x-token'))) return next();
  res.status(401).json({ error: 'Please log in' });
});

const wrap = (fn) => async (req, res) => {
  try {
    const out = await fn(req, res);
    if (!res.headersSent) res.json(out === undefined ? { ok: true } : out);
  } catch (e) {
    res.status(e.code === 409 ? 409 : 400).json({ error: e.message });
  }
};

// ---------- overall state (the dashboard polls this every 2 seconds) ----------
app.get('/api/state', wrap(() => ({
  waAccounts: wa.list(),
  emailAccounts: email.list(),
  queue: queue.status(),
  unread: db.get().chats.reduce((n, c) => n + (c.unread || 0), 0),
  aiAvailable: ai.available(),
  notifyConfigured: !!process.env.NTFY_TOPIC,
  dryRun: DRY_RUN,
})));

// ---------- WhatsApp accounts ----------
app.post('/api/wa', wrap((req) => wa.create(req.body.label)));
app.post('/api/wa/:id/connect', wrap((req) => { wa.connect(req.params.id).catch((e) => console.error(e)); }));
app.post('/api/wa/:id/disconnect', wrap((req) => wa.disconnect(req.params.id)));
app.post('/api/wa/:id/logout', wrap((req) => wa.logout(req.params.id)));
app.delete('/api/wa/:id', wrap((req) => wa.remove(req.params.id)));

// ---------- Email accounts ----------
app.get('/api/email/presets', wrap(() => email.PRESETS));
app.post('/api/email', wrap(async (req) => {
  const acc = email.create(req.body);
  email.startReceiving(acc.id).catch(() => {});
  return acc;
}));
app.post('/api/email/:id/test', wrap(async (req) => { await email.test(req.params.id); return { ok: true }; }));
app.delete('/api/email/:id', wrap((req) => email.remove(req.params.id)));

// ---------- Contacts ----------
app.get('/api/contacts', wrap(() => db.get().contacts));
app.post('/api/contacts', wrap((req) => importer.saveContacts([req.body], 'manual')));
app.put('/api/contacts/:id', wrap((req) => {
  const c = db.get().contacts.find((x) => x.id === req.params.id);
  if (!c) throw new Error('Contact not found');
  for (const k of ['name', 'company', 'notes', 'tags']) if (req.body[k] !== undefined) c[k] = req.body[k];
  if (req.body.phone !== undefined) c.phone = importer.normalizePhone(req.body.phone);
  if (req.body.email !== undefined) c.email = String(req.body.email).trim().toLowerCase();
  if (req.body.optedOut !== undefined) c.optedOut = !!req.body.optedOut;
  db.save();
  return c;
}));
app.post('/api/contacts/delete', wrap((req) => {
  const ids = new Set(req.body.ids || []);
  const d = db.get();
  d.contacts = d.contacts.filter((c) => !ids.has(c.id));
  db.save();
}));

// ---------- Import from files ----------
app.post('/api/import/preview', upload.single('file'), wrap(async (req) => {
  if (!req.file) throw new Error('No file uploaded');
  const name = Buffer.from(req.file.originalname, 'latin1').toString('utf8');
  return importer.parseFile(req.file.buffer, name, {
    useAI: req.body.useAI === 'true',
    country: req.body.country || undefined,
  });
}));
app.post('/api/import/save', wrap((req) => importer.saveContacts(req.body.rows || [], req.body.source || 'import')));

// ---------- AI helpers ----------
app.post('/api/ai/draft', wrap((req) => ai.draftTemplate(req.body)));
app.post('/api/ai/polish', wrap(async (req) => ({ text: await ai.polish(req.body) })));

// ---------- Campaigns ----------
app.get('/api/campaigns', wrap(() => queue.list()));
app.post('/api/campaigns', wrap((req) => queue.create(req.body)));
app.get('/api/campaigns/:id', wrap((req) => queue.detail(req.params.id)));
app.post('/api/campaigns/:id/start', wrap((req) => queue.setStatus(req.params.id, 'running')));
app.post('/api/campaigns/:id/pause', wrap((req) => queue.setStatus(req.params.id, 'paused')));
app.post('/api/campaigns/:id/retry', wrap((req) => queue.retryFailed(req.params.id)));
app.delete('/api/campaigns/:id', wrap((req) => queue.remove(req.params.id)));

// ---------- Inbox ----------
app.get('/api/chats', wrap(() => chatList()));
app.get('/api/chats/:id', wrap((req) => {
  const c = db.get().chats.find((x) => x.id === req.params.id);
  if (!c) throw new Error('Chat not found');
  if (c.unread) { c.unread = 0; db.save(); }
  return c;
}));
app.post('/api/chats/:id/send', wrap(async (req) => {
  const c = db.get().chats.find((x) => x.id === req.params.id);
  if (!c) throw new Error('Chat not found');
  let text = String(req.body.text || '').trim();
  if (!text) throw new Error('Message is empty');
  if (req.body.polish && ai.available()) text = await ai.polish({ text, channel: c.channel });
  await autoreply.sendReply(c.channel, c.accountId, c.address, text, false);
  return { ok: true, text };
}));
app.post('/api/chats/:id/suggest', wrap(async (req) => {
  const c = db.get().chats.find((x) => x.id === req.params.id);
  if (!c) throw new Error('Chat not found');
  return ai.reply({ chat: c, channel: c.channel });
}));
app.post('/api/chats/:id/ai', wrap((req) => {
  const c = db.get().chats.find((x) => x.id === req.params.id);
  if (!c) throw new Error('Chat not found');
  c.aiPaused = !!req.body.paused;
  db.save();
  return { aiPaused: c.aiPaused };
}));

// ---------- Catalog ----------
app.get('/api/catalog', wrap(() => db.get().catalog));
app.post('/api/catalog', wrap((req) => {
  const p = { id: db.id('p_'), name: '', sku: '', price: '', description: '', tags: '', ...req.body };
  if (!String(p.name).trim()) throw new Error('Product name is required');
  db.get().catalog.push(p);
  db.save();
  return p;
}));
app.put('/api/catalog/:id', wrap((req) => {
  const p = db.get().catalog.find((x) => x.id === req.params.id);
  if (!p) throw new Error('Product not found');
  Object.assign(p, req.body, { id: p.id });
  db.save();
  return p;
}));
app.delete('/api/catalog/:id', wrap((req) => {
  const d = db.get();
  d.catalog = d.catalog.filter((x) => x.id !== req.params.id);
  db.save();
}));
app.post('/api/catalog/import', upload.single('file'), wrap((req) => {
  if (!req.file) throw new Error('No file uploaded');
  const wb = XLSX.read(req.file.buffer, { type: 'buffer' });
  const rows = XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], { defval: '', raw: false });
  const pick = (r, re) => { const k = Object.keys(r).find((x) => re.test(x)); return k ? String(r[k]).trim() : ''; };
  let added = 0;
  for (const r of rows) {
    const name = pick(r, /name|product|item|title|产品|名称/i);
    if (!name) continue;
    db.get().catalog.push({
      id: db.id('p_'), name,
      sku: pick(r, /sku|code|model|型号|编号/i),
      price: pick(r, /price|cost|rate|价格|单价/i),
      description: pick(r, /desc|detail|spec|feature|描述|说明/i),
      tags: pick(r, /tag|categor|type|类别|分类/i),
    });
    added++;
  }
  db.save();
  return { added };
}));

// ---------- Settings ----------
app.get('/api/settings', wrap(() => db.get().settings));
app.put('/api/settings', wrap((req) => {
  const s = db.get().settings;
  for (const k of Object.keys(s)) if (req.body[k]) s[k] = { ...s[k], ...req.body[k] };
  db.save();
  return s;
}));
app.post('/api/notify/test', wrap(async () => {
  if (!process.env.NTFY_TOPIC) throw new Error('Set NTFY_TOPIC in the .env file first');
  const ok = await notify.push('Test notification', 'Your customer management system can reach your phone.');
  if (!ok) throw new Error('Could not send the notification');
}));
app.get('/api/log', wrap(() => db.get().log.slice(0, 200)));

// ---------- start ----------
function start() {
  return new Promise((resolve) => {
    const server = app.listen(PORT, '127.0.0.1', () => {
      console.log(`Customer system running: http://127.0.0.1:${PORT}${DRY_RUN ? '   (DRY RUN: nothing is really sent)' : ''}`);
      autoreply.start();
      queue.start();
      wa.restoreAll();
      email.restoreAll();
      resolve(server);
    });
  });
}

process.on('SIGINT', () => { db.saveNow(); process.exit(0); });
process.on('SIGTERM', () => { db.saveNow(); process.exit(0); });
process.on('unhandledRejection', (e) => console.error('Unhandled:', e));

if (require.main === module) start();
module.exports = { start, app, PORT };
