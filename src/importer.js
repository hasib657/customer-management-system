// Read contacts (name, WhatsApp number, email, company) from Excel, CSV, Word, PDF or text files.
const path = require('path');
const XLSX = require('xlsx');
const mammoth = require('mammoth');
const pdfParse = require('pdf-parse/lib/pdf-parse.js');
const { parsePhoneNumberFromString } = require('libphonenumber-js');
const ai = require('./ai');
const db = require('./db');

const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const PHONE_RE = /(?:\+|00)?\d[\d\s\-().]{6,}\d/g;

const HEADER_MAP = {
  name: /^(full\s*)?name|contact|customer|person|姓名|名字|联系人|客户|nombre|nom$/i,
  company: /company|business|organi[sz]ation|firm|公司|企业|empresa/i,
  phone: /whats\s*app|phone|mobile|cell|tel|number|contact\s*no|手机|电话|号码|móvil|telefono/i,
  email: /e-?mail|mail|邮箱|邮件|correo/i,
  notes: /note|remark|comment|interest|product|requirement|备注|需求/i,
};

function normalizePhone(raw, country) {
  if (!raw) return '';
  let s = String(raw).trim();
  if (s.startsWith('00')) s = '+' + s.slice(2);
  const digits = s.replace(/[^\d+]/g, '');
  if (digits.replace(/\D/g, '').length < 7) return '';
  const p = parsePhoneNumberFromString(digits, country || process.env.DEFAULT_COUNTRY || 'BD');
  if (p && p.isValid()) return p.number; // E.164 like +8801712345678
  // keep long international-looking numbers even if the library is unsure
  const only = digits.replace(/\D/g, '');
  return only.length >= 10 && only.length <= 15 ? '+' + only : '';
}

function cleanEmail(e) {
  const m = String(e || '').match(EMAIL_RE);
  return m ? m[0].toLowerCase() : '';
}

function cleanName(s) {
  return String(s || '')
    .replace(EMAIL_RE, ' ')
    .replace(PHONE_RE, ' ')
    .replace(/^(name|contact|customer|姓名|联系人)\s*[:：-]\s*/i, '')
    .replace(/(phone|mobile|tel|whatsapp|email|e-mail|手机|电话|邮箱)\s*[:：]?\s*$/i, '')
    .replace(/[|,;:•\-–]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80);
}

// ---------- spreadsheets ----------
function fromSheet(buffer) {
  const wb = XLSX.read(buffer, { type: 'buffer' });
  const out = [];
  for (const sheetName of wb.SheetNames) {
    const rows = XLSX.utils.sheet_to_json(wb.Sheets[sheetName], { header: 1, raw: false, defval: '' });
    if (!rows.length) continue;
    // find a header row in the first 10 rows
    let headerIdx = -1;
    let map = {};
    for (let i = 0; i < Math.min(10, rows.length); i++) {
      const m = {};
      rows[i].forEach((cell, col) => {
        const c = String(cell).trim();
        if (!c || c.length > 40) return;
        for (const [key, re] of Object.entries(HEADER_MAP)) {
          if (m[key] === undefined && re.test(c)) { m[key] = col; break; }
        }
      });
      if (m.phone !== undefined || m.email !== undefined) { headerIdx = i; map = m; break; }
    }
    for (let i = headerIdx + 1; i < rows.length; i++) {
      const row = rows[i];
      if (!row.some((c) => String(c).trim())) continue;
      if (headerIdx >= 0) {
        out.push({
          name: map.name !== undefined ? cleanName(row[map.name]) : '',
          company: map.company !== undefined ? String(row[map.company]).trim() : '',
          phone: map.phone !== undefined ? String(row[map.phone]) : '',
          email: map.email !== undefined ? String(row[map.email]) : '',
          notes: map.notes !== undefined ? String(row[map.notes]).trim() : '',
        });
      } else {
        out.push(...fromText(row.join(' | ')));
      }
    }
  }
  return out;
}

// ---------- free text (Word, PDF, txt) ----------
function fromText(text) {
  const lines = String(text).split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const out = [];
  let cur = { name: '', company: '', phone: '', email: '', notes: '' };
  const push = () => {
    if (cur.phone || cur.email) out.push(cur);
    cur = { name: '', company: '', phone: '', email: '', notes: '' };
  };

  for (const line of lines) {
    const emails = line.match(EMAIL_RE) || [];
    const phones = (line.match(PHONE_RE) || []).filter((p) => p.replace(/\D/g, '').length >= 7);
    const rest = cleanName(line);
    const labelled = /^(name|contact|customer|姓名|联系人)\s*[:：]/i.test(line);
    const companyLine = /^(company|公司)\s*[:：]/i.test(line);

    if (emails.length + phones.length >= 2 || (rest && (emails.length || phones.length) && !labelled)) {
      // a full contact on one line (e.g. "John Smith, +8801..., john@x.com")
      push();
      cur = { name: rest, company: '', phone: phones[0] || '', email: emails[0] || '', notes: '' };
      push();
      continue;
    }
    if (companyLine) { cur.company = line.replace(/^(company|公司)\s*[:：]\s*/i, '').trim(); continue; }
    if (labelled || (!emails.length && !phones.length && rest && rest.length <= 60 && /[A-Za-zঀ-৿一-鿿]/.test(rest))) {
      if (cur.phone || cur.email) push();
      if (labelled || !cur.name) cur.name = rest;
      continue;
    }
    if (phones.length) { if (cur.phone) push(); cur.phone = phones[0]; }
    if (emails.length) { if (cur.email) push(); cur.email = emails[0]; }
  }
  push();
  return out;
}

async function readText(buffer, ext) {
  if (ext === '.docx') return (await mammoth.extractRawText({ buffer })).value;
  if (ext === '.pdf') return (await pdfParse(buffer)).text;
  return buffer.toString('utf8');
}

// Clean, normalise and de-duplicate, and mark rows that already exist
function finalize(rows, country) {
  const existing = db.get().contacts;
  const seen = new Set();
  const result = [];
  for (const r of rows) {
    const phone = normalizePhone(r.phone, country);
    const email = cleanEmail(r.email);
    if (!phone && !email) continue;
    const key = phone || email;
    if (seen.has(key)) continue;
    seen.add(key);
    const dup = existing.find((c) => (phone && c.phone === phone) || (email && c.email === email));
    result.push({
      name: cleanName(r.name),
      company: String(r.company || '').trim(),
      phone,
      email,
      notes: String(r.notes || '').trim(),
      duplicate: !!dup,
    });
  }
  return result;
}

async function parseFile(buffer, filename, { useAI = false, country } = {}) {
  const ext = path.extname(filename).toLowerCase();
  let rows = [];
  let method = 'pattern';
  const warnings = [];

  if (['.xlsx', '.xls', '.csv', '.ods'].includes(ext)) {
    rows = fromSheet(buffer);
    method = 'spreadsheet';
  } else if (['.docx', '.pdf', '.txt'].includes(ext)) {
    const text = await readText(buffer, ext);
    if (!text.trim()) warnings.push('No text found. If this is a scanned PDF, it needs OCR first.');
    if (useAI && ai.available() && text.trim()) {
      try {
        rows = await ai.extractContacts(text);
        method = 'ai';
        if (text.length > 30000) warnings.push('Long file: AI read only the first part. Pattern search was used for the rest.');
        if (text.length > 30000) rows = rows.concat(fromText(text.slice(30000)));
      } catch (e) {
        warnings.push('AI extraction failed (' + e.message + '), used pattern search instead.');
        rows = fromText(text);
      }
    } else {
      rows = fromText(text);
    }
  } else if (ext === '.doc') {
    throw new Error('Old .doc files are not supported. Open it in Word and "Save As" .docx, then upload again.');
  } else {
    throw new Error('Unsupported file type: ' + ext);
  }
  const contacts = finalize(rows, country);
  return { contacts, method, warnings };
}

function saveContacts(rows, source = 'import') {
  const d = db.get();
  let added = 0;
  let updated = 0;
  for (const r of rows) {
    const phone = normalizePhone(r.phone);
    const email = cleanEmail(r.email);
    if (!phone && !email) continue;
    const existing = d.contacts.find((c) => (phone && c.phone === phone) || (email && c.email === email));
    if (existing) {
      existing.name = existing.name || r.name || '';
      existing.company = existing.company || r.company || '';
      existing.phone = existing.phone || phone;
      existing.email = existing.email || email;
      if (r.notes && !String(existing.notes || '').includes(r.notes)) existing.notes = [existing.notes, r.notes].filter(Boolean).join('\n');
      updated++;
    } else {
      d.contacts.push({
        id: db.id('ct_'),
        name: r.name || '',
        company: r.company || '',
        phone,
        email,
        notes: r.notes || '',
        tags: r.tags || '',
        optedOut: false,
        source,
        createdAt: new Date().toISOString(),
      });
      added++;
    }
  }
  db.save();
  return { added, updated };
}

module.exports = { parseFile, saveContacts, normalizePhone, fromText, fromSheet };
