const express = require('express');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const pino = require('pino');

const app = express();
app.set('trust proxy', 1);
app.use(express.json());
const recent = new Map();
let active = 0;

app.get('/', (_, res) => res.sendFile(path.join(__dirname, 'index.html')));

app.post('/pair', async (req, res) => {
  const phone = String(req.body.phone || '').replace(/\D/g, '');
  if (!/^[1-9]\d{7,14}$/.test(phone)) return res.status(400).json({ error: 'Enter your number with country code, e.g. 2547XXXXXXXX.' });
  if (Date.now() - (recent.get(req.ip) || 0) < 60000) return res.status(429).json({ error: 'Wait one minute before asking for another code.' });
  if (active >= 5) return res.status(503).json({ error: 'The server is busy. Try again shortly.' });
  recent.set(req.ip, Date.now());
  active++;

  let sock, dir, done = false;
  const finish = () => {
    if (done) return;
    done = true; active--; clearTimeout(timer);
    try { sock?.end(); } catch {}
    if (dir) setTimeout(() => fs.rmSync(dir, { recursive: true, force: true }), 2000);
  };
  const fail = () => {
    if (!res.headersSent) res.status(500).json({ error: 'Could not get a code. Try again in a minute.' });
    finish();
  };
  const timer = setTimeout(fail, 180000);

  try {
    const B = await import('@whiskeysockets/baileys');
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pair-'));
    const { version } = await B.fetchLatestBaileysVersion();
    let asked = false;

    const connect = async () => {
      const { state, saveCreds } = await B.useMultiFileAuthState(dir);
      sock = B.default({ version, auth: state, logger: pino({ level: 'silent' }), browser: B.Browsers.ubuntu('Chrome') });
      sock.ev.on('creds.update', saveCreds);
      sock.ev.on('connection.update', async ({ connection, lastDisconnect, qr }) => {
        try {
          if (qr && !asked) {
            asked = true;
            const code = await sock.requestPairingCode(phone);
            res.json({ code });
          }
          if (connection === 'open') {
            await new Promise(r => setTimeout(r, 5000));
            await saveCreds();
            const id = 'ADEZ~' + zlib.gzipSync(fs.readFileSync(path.join(dir, 'creds.json'))).toString('base64');
            const me = B.jidNormalizedUser(sock.user.id);
            await sock.sendMessage(me, { text: id });
            await sock.sendMessage(me, { text: 'Copy the message above into SESSION_ID. Never share it: it gives full access to your WhatsApp.' });
            setTimeout(finish, 3000);
          }
          if (connection === 'close' && !done) {
            const status = lastDisconnect?.error?.output?.statusCode;
            if (status === B.DisconnectReason.restartRequired) await connect();
            else fail();
          }
        } catch (e) { console.error(e.message); fail(); }
      });
    };
    await connect();
  } catch (e) { console.error(e.message); fail(); }
});

app.get('/health', (_, res) => res.json({ status: 'ok' }));

// Keep alive: ping our public URL every 5 minutes, retry after 1 minute if it fails
const URL_BASE = (process.env.APP_URL || '').replace(/\/+$/, '');
async function keepAlive() {
  let wait = 5 * 60 * 1000;
  try {
    const r = await fetch(`${URL_BASE}/health`, { signal: AbortSignal.timeout(15000) });
    if (!r.ok) throw new Error(`status ${r.status}`);
  } catch (e) {
    console.error('Keep alive failed:', e.message);
    wait = 60 * 1000;
  }
  setTimeout(keepAlive, wait);
}
if (URL_BASE) setTimeout(keepAlive, 30000);

app.listen(process.env.PORT || 3000, () => console.log('Pair site running'));
