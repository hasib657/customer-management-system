// Conversation storage (WhatsApp + email in one inbox) and a shared event bus.
const { EventEmitter } = require('events');
const db = require('./db');

const bus = new EventEmitter();

function findChat(channel, accountId, address) {
  return db.get().chats.find(
    (c) => c.channel === channel && c.accountId === accountId && c.address === address
  );
}

function addMessage({ channel, accountId, address, name, dir, text, subject, auto = false }) {
  const d = db.get();
  let chat = findChat(channel, accountId, address);
  if (!chat) {
    chat = {
      id: db.id('c_'),
      channel,
      accountId,
      address,
      name: name || address,
      messages: [],
      unread: 0,
      aiPaused: false,
      updatedAt: null,
    };
    d.chats.push(chat);
  }
  if (name && (!chat.name || chat.name === chat.address)) chat.name = name;
  const msg = { id: db.id('m_'), dir, text, subject: subject || '', auto, at: new Date().toISOString() };
  chat.messages.push(msg);
  if (chat.messages.length > 300) chat.messages.splice(0, chat.messages.length - 300);
  if (dir === 'in') chat.unread += 1;
  chat.updatedAt = msg.at;
  db.save();
  return { chat, msg };
}

function chatList() {
  return db
    .get()
    .chats.map((c) => ({
      id: c.id,
      channel: c.channel,
      accountId: c.accountId,
      address: c.address,
      name: c.name,
      unread: c.unread,
      aiPaused: c.aiPaused,
      updatedAt: c.updatedAt,
      last: c.messages[c.messages.length - 1] || null,
    }))
    .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
}

module.exports = { bus, addMessage, findChat, chatList };
