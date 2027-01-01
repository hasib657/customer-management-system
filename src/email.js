// Email accounts: send with SMTP (nodemailer), receive with IMAP IDLE (imapflow).
const nodemailer = require('nodemailer');
const { ImapFlow } = require('imapflow');
const { simpleParser } = require('mailparser');
const db = require('./db');
const { bus, addMessage, findChat } = require('./chats');

const DRY_RUN = String(process.env.DRY_RUN).toLowerCase() === 'true';
const runtime = new Map(); // id -> { transporter, imap, status, error, retryTimer }

// Common settings so users only type email + app password
const PRESETS = {
  gmail: { smtp: { host: 'smtp.gmail.com', port: 465, secure: true }, imap: { host: 'imap.gmail.com', port: 993, secure: true } },
  outlook: { smtp: { host: 'smtp.office365.com', port: 587, secure: false }, imap: { host: 'outlook.office365.com', port: 993, secure: true } },
  yahoo: { smtp: { host: 'smtp.mail.yahoo.com', port: 465, secure: true }, imap: { host: 'imap.mail.yahoo.com', port: 993, secure: true } },
  zoho: { smtp: { host: 'smtp.zoho.com', port: 465, secure: true }, imap: { host: 'imap.zoho.com', port: 993, secure: true } },
};

function rt(id) {
  if (!runtime.has(id)) runtime.set(id, { transporter: null, imap: null, status: 'idle', error: null, retryTimer: null });
  return runtime.get(id);
}

function publicView(a) {
  const r = rt(a.id);
  return { id: a.id, label: a.label, email: a.email, fromName: a.fromName, provider: a.provider,
    smtp: a.smtp, imap: a.imap, status: r.status, error: r.error };
}

function list() {
  return db.get().emailAccounts.map(publicView);
}

function create(body) {
  const preset = PRESETS[body.provider] || {};
  const acc = {
    id: db.id('em_'),
    label: body.label || body.email,
    email: String(body.email || '').trim(),
    fromName: body.fromName || '',
    provider: body.provider || 'custom',
    password: body.password || '',
    smtp: { ...(preset.smtp || {}), ...(body.smtp || {}) },
    imap: { ...(preset.imap || {}), ...(body.imap || {}) },
    receive: body.receive !== false,
  };
  if (!acc.email || !acc.password) throw new Error('Email and password are required');
  if (!acc.smtp.host) throw new Error('SMTP server is required for custom accounts');
  db.get().emailAccounts.push(acc);
  db.save();
  return publicView(acc);
}

function account(id) {
  const acc = db.get().emailAccounts.find((a) => a.id === id);
  if (!acc) throw new Error('Email account not found');
  return acc;
}

function transporter(acc) {
  const r = rt(acc.id);
  if (!r.transporter) {
    r.transporter = nodemailer.createTransport({
      host: acc.smtp.host,
      port: Number(acc.smtp.port) || 465,
      secure: !!acc.smtp.secure,
      auth: { user: acc.email, pass: acc.password },
    });
  }
  return r.transporter;
}

async function test(id) {
  const acc = account(id);
  if (DRY_RUN) return true;
  await transporter(acc).verify();
  return true;
}

async function send(id, to, subject, text, { inReplyTo } = {}) {
  const acc = account(id);
  const from = acc.fromName ? `"${acc.fromName}" <${acc.email}>` : acc.email;
  if (DRY_RUN) {
    console.log(`[DRY RUN] Email ${acc.email} -> ${to}: ${subject}`);
  } else {
    await transporter(acc).sendMail({
      from, to, subject, text,
      html: textToHtml(text),
      ...(inReplyTo ? { inReplyTo, references: inReplyTo } : {}),
    });
  }
  return addMessage({ channel: 'email', accountId: id, address: to.toLowerCase(), dir: 'out', text, subject });
}

function textToHtml(text) {
  const esc = String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  return `<div style="font-family:Arial,sans-serif;font-size:14px;line-height:1.5">${esc.replace(/\n/g, '<br>')}</div>`;
}

// ---------- receiving ----------
async function startReceiving(id) {
  const acc = account(id);
  const r = rt(id);
  clearTimeout(r.retryTimer);
  if (DRY_RUN) { r.status = 'ready'; return; }
  if (!acc.receive || !acc.imap || !acc.imap.host) { r.status = 'send-only'; return; }
  if (r.imap) { try { await r.imap.logout(); } catch (_) { /* ignore */ } }

  const client = new ImapFlow({
    host: acc.imap.host,
    port: Number(acc.imap.port) || 993,
    secure: acc.imap.secure !== false,
    auth: { user: acc.email, pass: acc.password },
    logger: false,
  });
  r.imap = client;
  r.status = 'starting';
  r.error = null;

  let lastUid = 0;
  let busy = false;

  const fetchNew = async () => {
    if (busy) return;
    busy = true;
    try {
      for await (const m of client.fetch({ uid: `${lastUid + 1}:*` }, { uid: true, source: true }, { uid: true })) {
        if (m.uid <= lastUid) continue;
        lastUid = m.uid;
        await handleIncoming(acc, m.source);
      }
    } catch (e) {
      console.error('IMAP fetch error', acc.email, e.message);
    } finally {
      busy = false;
    }
  };

  client.on('exists', fetchNew);
  client.on('error', (e) => { r.error = e.message; });
  client.on('close', () => {
    r.status = 'disconnected';
    r.imap = null;
    r.retryTimer = setTimeout(() => startReceiving(id).catch(() => {}), 60_000);
  });

  try {
    await client.connect();
    await client.mailboxOpen('INBOX');
    lastUid = (client.mailbox.uidNext || 1) - 1; // only new mail from now on
    r.status = 'ready';
    db.addLog('email', `${acc.email} is listening for new mail`);
  } catch (e) {
    r.status = 'error';
    r.error = e.message;
    r.imap = null;
    r.retryTimer = setTimeout(() => startReceiving(id).catch(() => {}), 120_000);
  }
}

async function handleIncoming(acc, source) {
  const mail = await simpleParser(source);
  const fromObj = mail.from && mail.from.value && mail.from.value[0];
  if (!fromObj || !fromObj.address) return;
  const address = fromObj.address.toLowerCase();
  // skip robots, bounces, own mail and auto-replies (prevents reply loops)
  const auto = mail.headers.get('auto-submitted');
  if (auto && String(auto).toLowerCase() !== 'no') return;
  if (mail.headers.get('x-autoreply') || mail.headers.get('list-unsubscribe')) return;
  if (/no-?reply|mailer-daemon|postmaster|notification/i.test(address)) return;
  if (address === acc.email.toLowerCase()) return;

  const text = (mail.text || '').split(/\n>|\nOn .+wrote:/)[0].trim().slice(0, 4000);
  const { chat } = addMessage({
    channel: 'email', accountId: acc.id, address, name: fromObj.name || '',
    dir: 'in', text, subject: mail.subject || '',
  });
  chat.lastMessageId = mail.messageId || null;
  db.save();
  bus.emit('incoming', {
    channel: 'email', accountId: acc.id, chatId: chat.id, address,
    name: fromObj.name || '', text, subject: mail.subject || '',
  });
}

async function reply(id, address, text) {
  const chat = findChat('email', id, address);
  const lastIn = chat ? [...chat.messages].reverse().find((m) => m.dir === 'in' && m.subject) : null;
  const subject = lastIn ? (/^re:/i.test(lastIn.subject) ? lastIn.subject : 'Re: ' + lastIn.subject) : 'Re: your message';
  return send(id, address, subject, text, { inReplyTo: chat && chat.lastMessageId });
}

async function remove(id) {
  const r = rt(id);
  clearTimeout(r.retryTimer);
  if (r.imap) { try { await r.imap.logout(); } catch (_) { /* ignore */ } }
  runtime.delete(id);
  const d = db.get();
  d.emailAccounts = d.emailAccounts.filter((a) => a.id !== id);
  db.save();
}

function isReady(id) {
  const acc = db.get().emailAccounts.find((a) => a.id === id);
  return !!acc; // sending works whenever the account exists; errors are handled per message
}

async function restoreAll() {
  for (const acc of db.get().emailAccounts) startReceiving(acc.id).catch((e) => console.error(e));
}

module.exports = { PRESETS, list, create, test, send, reply, remove, isReady, startReceiving, restoreAll };
