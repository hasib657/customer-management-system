// Gemini AI: professional writing, personalised messages, auto-replies with catalog suggestions.
const db = require('./db');

let client = null;
function gemini() {
  if (!process.env.GEMINI_API_KEY) return null;
  if (!client) {
    const { GoogleGenAI } = require('@google/genai');
    client = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });
  }
  return client;
}

const MODEL = () => process.env.GEMINI_MODEL || 'gemini-flash-latest';

function available() {
  return !!process.env.GEMINI_API_KEY;
}

function companyBlock() {
  const c = db.get().settings.company;
  return [
    `Company name: ${c.name || '(not set)'}`,
    c.about ? `About the company: ${c.about}` : '',
    c.website ? `Website: ${c.website}` : '',
    c.signature ? `Signature to use at the end of emails:\n${c.signature}` : '',
    `Write in: ${c.language || 'English'} (but if the customer writes in another language, answer in their language).`,
  ].filter(Boolean).join('\n');
}

function catalogBlock(limit = 150) {
  const items = db.get().catalog.slice(0, limit);
  if (!items.length) return 'Product catalog: (empty)';
  return 'Product catalog (only recommend items from this list, never invent products or prices):\n' +
    items.map((p) => `- id=${p.id} | ${p.name}${p.sku ? ' | SKU ' + p.sku : ''}${p.price ? ' | price ' + p.price : ''}${p.description ? ' | ' + String(p.description).slice(0, 200) : ''}${p.tags ? ' | tags: ' + p.tags : ''}`).join('\n');
}

async function askJSON(system, prompt) {
  const ai = gemini();
  if (!ai) throw new Error('GEMINI_API_KEY is not set');
  const res = await ai.models.generateContent({
    model: MODEL(),
    contents: prompt,
    config: { systemInstruction: system, responseMimeType: 'application/json', temperature: 0.7 },
  });
  const raw = (res.text || '').trim().replace(/^```json\s*|```$/g, '');
  return JSON.parse(raw);
}

const STYLE = `You write messages for a company's sales and customer-service team.
Style: professional, warm, clear and short. No exaggeration, no fake promises, no emojis in email (at most one in WhatsApp).
Never invent prices, discounts, delivery dates or products that are not given to you.
WhatsApp messages: under 90 words, no subject. Emails: under 180 words with a clear subject line.`;

// 1) Write a message template from a short brief
async function draftTemplate({ brief, channel = 'whatsapp' }) {
  const out = await askJSON(
    STYLE + '\n\n' + companyBlock() + '\n\n' + catalogBlock(60),
    `Write a ${channel} outreach message template based on this brief:\n"""${brief}"""\n` +
    `Use the placeholder {name} for the customer's name and {company} for their company if useful.\n` +
    `Return JSON: {"subject": "...(email only, else empty)", "body": "..."}`
  );
  return { subject: out.subject || '', body: out.body || '' };
}

// 2) Polish any text into professional style
async function polish({ text, channel = 'whatsapp' }) {
  const out = await askJSON(
    STYLE + '\n\n' + companyBlock(),
    `Rewrite this ${channel} message in a professional style. Keep the meaning and any placeholders like {name}.\n"""${text}"""\nReturn JSON: {"text": "..."}`
  );
  return out.text || text;
}

function fillPlaceholders(text, contact) {
  const first = String(contact.name || '').trim().split(/\s+/)[0] || '';
  return String(text || '')
    .replace(/\{name\}/gi, first || 'there')
    .replace(/\{full_name\}/gi, contact.name || '')
    .replace(/\{company\}/gi, contact.company || 'your company');
}

// 3) Personalise a campaign message for one contact (small natural variations reduce spam signals)
async function personalize({ subject, body, contact, channel, useAI }) {
  const base = { subject: fillPlaceholders(subject, contact), text: fillPlaceholders(body, contact) };
  if (!useAI || !available()) return base;
  try {
    const out = await askJSON(
      STYLE + '\n\n' + companyBlock(),
      `Here is a ${channel} message template and one customer.\n` +
      `Template subject: ${subject || '(none)'}\nTemplate body:\n"""${body}"""\n` +
      `Customer: name=${contact.name || 'unknown'}, company=${contact.company || 'unknown'}, notes=${contact.notes || 'none'}\n` +
      `Personalise it for this customer. Keep the same offer and meaning, vary the wording slightly so it does not look copy-pasted. ` +
      `If the name is unknown, use a polite greeting without a name.\n` +
      `Return JSON: {"subject": "...", "text": "..."}`
    );
    return { subject: out.subject || base.subject, text: out.text || base.text };
  } catch (e) {
    console.error('AI personalise failed, using template:', e.message);
    return base;
  }
}

// 4) Auto-reply to a customer, with catalog suggestions
async function reply({ chat, channel }) {
  const history = chat.messages.slice(-12).map((m) =>
    `${m.dir === 'in' ? 'Customer' : 'Company'}: ${m.subject ? '[' + m.subject + '] ' : ''}${m.text}`
  ).join('\n');
  const out = await askJSON(
    STYLE + '\n\n' + companyBlock() + '\n\n' + catalogBlock() +
    `\n\nRules for replies:
- Understand what the customer needs and suggest 1-3 matching catalog products (by name, with price if listed).
- If the question cannot be answered from the information given (exact delivery dates, custom quotes, payments, refunds, complaints, legal, anything you are unsure about), set "escalate": true and write a short polite holding reply saying a team member will get back soon.
- If the customer is angry, asks for a human, or asks to stop messages, set "escalate": true.
- If the customer says STOP / unsubscribe / don't message me, set "optOut": true and reply with one short polite confirmation.`,
    `Channel: ${channel}\nCustomer name: ${chat.name}\nConversation so far:\n${history}\n\n` +
    `Return JSON: {"reply": "...", "productIds": ["..."], "intent": "question|price|order|complaint|greeting|other", "escalate": false, "optOut": false, "reason": "short reason"}`
  );
  return {
    reply: out.reply || '',
    productIds: Array.isArray(out.productIds) ? out.productIds : [],
    intent: out.intent || 'other',
    escalate: !!out.escalate,
    optOut: !!out.optOut,
    reason: out.reason || '',
  };
}

// 5) Find contacts in messy text (used by the importer for Word/PDF)
async function extractContacts(text) {
  const out = await askJSON(
    'You extract contact details from documents. Return only data that is really present. Do not invent anything.',
    `Find every person or company contact in this text. For each give name, company, phone (WhatsApp) and email if present.\n` +
    `Text:\n"""${text.slice(0, 30000)}"""\n` +
    `Return JSON: {"contacts": [{"name": "", "company": "", "phone": "", "email": ""}]}`
  );
  return Array.isArray(out.contacts) ? out.contacts : [];
}

module.exports = { available, draftTemplate, polish, personalize, reply, extractContacts, fillPlaceholders };
