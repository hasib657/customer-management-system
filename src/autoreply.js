// Handles every incoming message: saves the customer, notifies your phone, and (optionally) auto-replies with AI.
const db = require('./db');
const { bus } = require('./chats');
const wa = require('./whatsapp');
const email = require('./email');
const ai = require('./ai');
const notify = require('./notify');
const { normalizePhone } = require('./importer');

const pending = new Map(); // chatId -> timeout (wait for the customer to finish typing several messages)
const STOP_RE = /^\s*(stop|unsubscribe|remove me|don'?t (message|contact) me|退订|取消订阅)\b/i;

function accountLabel(channel, accountId) {
  const d = db.get();
  const list = channel === 'whatsapp' ? d.waAccounts : d.emailAccounts;
  const a = list.find((x) => x.id === accountId);
  return a ? a.label : channel;
}

function findOrCreateContact(channel, address, name) {
  const d = db.get();
  const phone = channel === 'whatsapp' && !address.includes('@') ? normalizePhone('+' + address) : '';
  const mail = channel === 'email' ? address.toLowerCase() : '';
  if (!phone && !mail) return { optedOut: false }; // private WhatsApp id without a number: don't save
  let c = d.contacts.find((x) => (phone && x.phone === phone) || (mail && x.email === mail));
  if (!c) {
    c = { id: db.id('ct_'), name: name || '', company: '', phone, email: mail, notes: '', tags: 'inbound',
      optedOut: false, source: 'inbound', createdAt: new Date().toISOString() };
    d.contacts.push(c);
    db.save();
  } else if (!c.name && name) {
    c.name = name;
    db.save();
  }
  return c;
}

async function sendReply(channel, accountId, address, text, auto = true) {
  if (channel === 'whatsapp') {
    const { chat, msg } = await wa.send(accountId, address, text);
    msg.auto = auto;
    return chat;
  }
  const { chat, msg } = await email.reply(accountId, address, text);
  msg.auto = auto;
  return chat;
}

function recentAutoCount(chat) {
  const hourAgo = Date.now() - 3600_000;
  return chat.messages.filter((m) => m.auto && new Date(m.at).getTime() > hourAgo).length;
}

async function runAI(chatId) {
  pending.delete(chatId);
  const d = db.get();
  const chat = d.chats.find((c) => c.id === chatId);
  if (!chat || chat.aiPaused) return;
  const settings = d.settings.autoReply;
  if (!settings.enabled || !ai.available()) return;
  if (recentAutoCount(chat) >= (Number(settings.maxPerChatPerHour) || 6)) {
    chat.aiPaused = true;
    db.save();
    notify.newMessage({ channel: chat.channel, accountLabel: accountLabel(chat.channel, chat.accountId),
      name: chat.name, address: chat.address, text: 'Auto-reply limit reached for this chat. Please reply yourself.', needsHuman: true });
    return;
  }
  try {
    const res = await ai.reply({ chat, channel: chat.channel });
    if (res.optOut) {
      const c = findOrCreateContact(chat.channel, chat.address, chat.name);
      c.optedOut = true;
    }
    if (res.reply) await sendReply(chat.channel, chat.accountId, chat.address, res.reply, true);
    if (res.escalate) {
      chat.aiPaused = true; // a human takes over this conversation
      notify.newMessage({ channel: chat.channel, accountLabel: accountLabel(chat.channel, chat.accountId),
        name: chat.name, address: chat.address, needsHuman: true,
        text: `${res.reason || 'Customer needs a person'}\nLast message: ${chat.messages.filter((m) => m.dir === 'in').slice(-1)[0]?.text || ''}` });
    }
    db.addLog('auto-reply', `${chat.name || chat.address}: ${res.intent}${res.escalate ? ' (escalated)' : ''}`);
    db.save();
  } catch (e) {
    console.error('Auto-reply failed:', e.message);
    db.addLog('error', 'Auto-reply failed: ' + e.message);
  }
}

function onIncoming(ev) {
  const d = db.get();
  const chat = d.chats.find((c) => c.id === ev.chatId);
  const contact = findOrCreateContact(ev.channel, ev.address, ev.name);

  // customer asked to stop: mark and confirm once
  if (STOP_RE.test(ev.text || '')) {
    contact.optedOut = true;
    if (chat) chat.aiPaused = true;
    db.save();
    sendReply(ev.channel, ev.accountId, ev.address,
      'Understood, you will not receive further messages from us. Thank you.', true).catch(() => {});
    notify.newMessage({ ...ev, accountLabel: accountLabel(ev.channel, ev.accountId), text: 'Customer unsubscribed: ' + ev.text });
    return;
  }

  notify.newMessage({ ...ev, accountLabel: accountLabel(ev.channel, ev.accountId) });

  const s = d.settings.autoReply;
  if (!s.enabled || !chat || chat.aiPaused || !ai.available()) return;
  const min = Math.max(1, Number(s.delayMinSec) || 5);
  const max = Math.max(min, Number(s.delayMaxSec) || 30);
  const wait = (min + Math.random() * (max - min)) * 1000;
  clearTimeout(pending.get(chat.id));
  pending.set(chat.id, setTimeout(() => runAI(chat.id), wait));
}

function start() {
  bus.on('incoming', onIncoming);
}

module.exports = { start, sendReply, runAI };
