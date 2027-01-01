# Customer Management System – WhatsApp + Email in one place

A desktop app that:

- connects **3–4 WhatsApp numbers** (QR login, using `whatsapp-web.js`) and **email accounts** (Gmail, Outlook, Yahoo, Zoho or any SMTP/IMAP),
- **imports contacts** (name, WhatsApp number, email, company) from **Excel, CSV, Word (.docx), PDF or text** files,
- **sends messages and emails automatically**, one by one, with a **random delay you choose** (5 seconds … 10 minutes), **daily limits** and **working hours**,
- **writes professional messages with Gemini AI**, and can personalise each message slightly,
- **auto-replies** to customers and **suggests products from your catalog**,
- shows **all chats in one inbox**, and
- sends **notifications to your phone** (free *ntfy* app).

---

## 1. Install (one time)

1. Install **Node.js 20 or newer** from https://nodejs.org (LTS version).
2. Install **Google Chrome** (WhatsApp runs inside Chrome in the background).
3. Unzip this folder, open a terminal (Windows: *Command Prompt* or *PowerShell*) inside it and run:

   ```
   npm install
   ```

4. Copy `.env.example` to a new file named `.env` and fill it in:
   - `APP_PASSWORD` – your own password for opening the app.
   - `GEMINI_API_KEY` – from https://aistudio.google.com → **Get API key**.
   - `NTFY_TOPIC` – a long random name, e.g. `myshop-alerts-8f3k2q`. Install the **ntfy** app on your phone and subscribe to the same name.
   - `CHROME_PATH` – only if WhatsApp does not start; put the path of your Chrome there (examples are in the file).
   - `DEFAULT_COUNTRY` – your country code (e.g. `BD`, `CN`, `IN`, `AE`) for numbers written without `+`.

## 2. Start

| Command | What it does |
|---|---|
| `npm run desktop` | Opens the app as a desktop window (Electron). |
| `npm start` | Runs it in your browser at **http://127.0.0.1:3200** |
| `npm run dry` | **Test mode**: nothing is really sent, messages are only printed. Try this first! |

## 3. First steps inside the app

1. **Settings** → fill in the company profile (what you sell, terms, signature). The AI uses this.
2. **Accounts** → *Add WhatsApp number* → **Connect** → scan the QR code on your phone (WhatsApp → *Linked devices* → *Link a device*). Repeat for each number.
3. **Accounts** → add your email accounts. For Gmail use an **App password** (Google account → Security → 2-Step Verification → App passwords).
4. **Catalog** → add products or import an Excel file of products.
5. **Contacts** → upload a file → check the preview table → **Save**.
6. **Send** → write the message (or click **Write it** to let AI write it) → choose numbers → **Create and start**.
7. **Inbox** → see replies, answer manually, or let AI auto-reply (turn on in **Settings → Auto-reply**).

## 4. Sending speed – guideline

Set this in **Settings → Sending speed**. Each account has its own timer, so 3 numbers at "~2 min" send about 3 messages every 2 minutes in total.

| Setting | Recommended | Why |
|---|---|---|
| Wait between messages | **90–150 sec** (≈2 min, random) | A random gap looks human; exact timers look like a bot. |
| WhatsApp per number per day | **20–50** for a new number, increase slowly over weeks | Sudden bulk sending gets numbers banned. |
| Email per account per day | Gmail/Outlook: **≤ 100–300** | Free mailboxes have daily caps and spam filters. |
| Working hours | 09:00–19:00, customer's time zone | Messages at night get reported. |
| Auto-reply wait | 5–30 sec | Feels natural. |

## 5. Important – please read

- **`whatsapp-web.js` is not an official WhatsApp API.** WhatsApp can ban numbers that send automated or bulk messages, especially to people who don't know you. To lower the risk:
  - message people who expect it (customers, leads who contacted you, trade-show contacts),
  - keep the delay and daily limits above,
  - turn on *AI personalises each message* so messages are not identical,
  - use a **separate number** for outreach, not your main business number,
  - stop if many people block you or don't reply.
- Anyone who replies **STOP / unsubscribe** is marked *unsubscribed* automatically and will never be messaged again.
- Your computer must stay **on and awake** for sending and auto-replies.
- All data (contacts, chats, email passwords, WhatsApp logins) is stored **only on this computer** in the `data` folder. Keep it private and back it up.
- Email: follow anti-spam rules in your country; every campaign email includes a "reply STOP" line by default.

## 6. Files

```
main.js            Electron desktop window
src/server.js      Local server + REST API (127.0.0.1:3200)
src/whatsapp.js    WhatsApp accounts (QR login, sessions per number, send/receive)
src/email.js       Email accounts (SMTP send, IMAP receive)
src/queue.js       Sending engine: random delay, daily limit, working hours
src/autoreply.js   Incoming messages: save, notify phone, AI auto-reply
src/ai.js          Gemini: write, polish, personalise, reply, extract contacts
src/importer.js    Read contacts from Excel/CSV/Word/PDF/text
src/notify.js      Phone notifications (ntfy)
src/db.js          Local JSON database (data/db.json)
public/            Dashboard (HTML/CSS/JS)
```

## 7. Problems?

- **QR code never appears** → set `SHOW_BROWSER=true` in `.env` to watch Chrome, check `CHROME_PATH`, and run `npm install whatsapp-web.js@latest` (WhatsApp Web changes often).
- **Email test fails** → use an App password, and check the SMTP/IMAP server and port.
- **AI buttons give an error** → check `GEMINI_API_KEY`; try `GEMINI_MODEL=gemini-2.5-flash` if the default name is not accepted.
- **Scanned PDF finds nothing** → it is an image; run OCR first or retype the list into Excel.
