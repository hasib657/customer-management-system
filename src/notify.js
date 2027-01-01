// Phone notifications using the free ntfy app (https://ntfy.sh).
// Install "ntfy" on your phone, subscribe to the topic in your .env (NTFY_TOPIC).
const db = require('./db');

async function push(title, message, { priority = 'default', tags = '' } = {}) {
  const topic = process.env.NTFY_TOPIC;
  if (!topic) return false;
  const server = (process.env.NTFY_SERVER || 'https://ntfy.sh').replace(/\/$/, '');
  try {
    const res = await fetch(`${server}/${encodeURIComponent(topic)}`, {
      method: 'POST',
      headers: {
        Title: encodeHeader(title),
        Priority: priority,
        ...(tags ? { Tags: tags } : {}),
      },
      body: String(message).slice(0, 1000),
    });
    return res.ok;
  } catch (e) {
    console.error('Notification failed:', e.message);
    return false;
  }
}

// HTTP headers must be plain ASCII; ntfy accepts RFC 2047 encoded titles
function encodeHeader(s) {
  const str = String(s);
  return /^[\x20-\x7E]*$/.test(str) ? str : `=?UTF-8?B?${Buffer.from(str).toString('base64')}?=`;
}

async function newMessage({ channel, accountLabel, name, address, text, needsHuman }) {
  if (!needsHuman && !db.get().settings.notifications.onEveryMessage) return;
  const icon = channel === 'whatsapp' ? 'speech_balloon' : 'email';
  const title = `${needsHuman ? '⚠ Needs you: ' : ''}${name || address} (${accountLabel})`;
  await push(title, text || '(no text)', { priority: needsHuman ? 'high' : 'default', tags: icon });
}

module.exports = { push, newMessage };
