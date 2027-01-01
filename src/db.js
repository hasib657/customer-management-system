// Simple JSON database with safe (atomic) saving.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, '..', 'data');
const FILE = path.join(DATA_DIR, 'db.json');

const DEFAULTS = {
  settings: {
    company: {
      name: '',
      about: '',
      signature: '',
      website: '',
      language: 'English',
    },
    sending: {
      minDelaySec: 90,          // random gap between messages (per account)
      maxDelaySec: 150,
      dailyLimitWhatsApp: 40,   // per WhatsApp number per day
      dailyLimitEmail: 100,     // per email account per day
      workStart: '09:00',
      workEnd: '19:00',
      workDays: [1, 2, 3, 4, 5, 6], // 0=Sun ... 6=Sat
      timezone: '',             // empty = this computer's timezone
    },
    autoReply: {
      enabled: false,
      delayMinSec: 5,
      delayMaxSec: 30,
      maxPerChatPerHour: 6,
    },
    notifications: {
      onEveryMessage: true,
    },
  },
  waAccounts: [],     // {id, label, status, phone, name}
  emailAccounts: [],  // {id, label, email, smtp:{}, imap:{}, status}
  contacts: [],       // {id, name, phone, email, company, notes, tags, optedOut, source, createdAt}
  campaigns: [],      // see queue.js
  chats: [],          // {id, channel, accountId, address, name, messages:[], unread, aiPaused}
  catalog: [],        // {id, name, sku, price, description, tags}
  counters: {},       // { 'YYYY-MM-DD': { accountId: count } }
  log: [],
};

let data = null;
let saveTimer = null;

function load() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  if (fs.existsSync(FILE)) {
    try {
      data = JSON.parse(fs.readFileSync(FILE, 'utf8'));
    } catch (e) {
      const bad = FILE + '.broken-' + Date.now();
      fs.copyFileSync(FILE, bad);
      console.error('db.json was damaged, a copy was saved to', bad);
      data = {};
    }
  } else {
    data = {};
  }
  // fill missing keys with defaults (deep for settings)
  for (const k of Object.keys(DEFAULTS)) {
    if (data[k] === undefined) data[k] = structuredClone(DEFAULTS[k]);
  }
  for (const k of Object.keys(DEFAULTS.settings)) {
    data.settings[k] = { ...DEFAULTS.settings[k], ...(data.settings[k] || {}) };
  }
  return data;
}

function save() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(saveNow, 300);
}

function saveNow() {
  clearTimeout(saveTimer);
  const tmp = FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
  fs.renameSync(tmp, FILE);
}

function get() {
  return data || load();
}

function id(prefix = '') {
  return prefix + crypto.randomBytes(6).toString('hex');
}

function addLog(type, text) {
  const d = get();
  d.log.unshift({ at: new Date().toISOString(), type, text });
  if (d.log.length > 500) d.log.length = 500;
  save();
}

module.exports = { load, get, save, saveNow, id, addLog, DATA_DIR };
