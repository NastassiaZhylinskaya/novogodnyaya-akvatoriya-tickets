// Веб-интерфейс: свободные билеты «Новогодняя акватория» + статус монитора.
// Запуск:  node tickets-ui.js [порт]     (по умолчанию 8787)
// Открыть: http://localhost:8787
//
// Без зависимостей: встроенный http + fetch (Node 18+).

const http = require('http');
const fs = require('fs');
const path = require('path');

const PORT = Number(process.argv[2] || process.env.PORT || 8787);
const HOST = process.env.HOST || (process.env.RENDER ? "0.0.0.0" : "127.0.0.1");
const LOG = path.join(__dirname, 'ticketpro-watch.log');
const CACHE_MS = 20000;

const BASE = 'https://legacy-widget.ticketpro.by/api/v1/booking-service/events/';
const HEADERS = {
  'User-Agent': 'Mozilla/5.0',
  Accept: 'application/json',
  'X-Session-Id': '11111111-1111-1111-1111-111111111111',
};

// Известные сеансы «Новогодней акватории» (id из booking-service).
const IDS = [];
for (let i = 50810; i <= 50885; i++) IDS.push(i);
IDS.push(51481, 51482, 51662, 51663, 51664, 51665, 52758, 52759, 52760);

const WATCHED = [50873, 50874, 50875];

// ---------- сканирование ----------

function fmtDate(t) {
  const [d, tm] = String(t).split(' ');
  const [y, m, day] = d.split('-');
  return `${day}.${m}.${y} ${tm.slice(0, 5)}`;
}

async function fetchJson(url) {
  for (let a = 1; a <= 3; a++) {
    try {
      const r = await fetch(url, { headers: HEADERS });
      return await r.json();
    } catch (e) {
      if (a === 3) throw e;
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
}

let cache = null;
let cacheAt = 0;
let scanning = null;

async function scan() {
  let next = 0;
  const sessions = [];
  async function worker() {
    while (next < IDS.length) {
      const id = IDS[next++];
      try {
        const e = await fetchJson(`${BASE}${id}`);
        if (e.name !== 'Новогодняя акватория') continue;
        const p = await fetchJson(`${BASE}${id}/places?widgetId=9`);
        const seats = p.seats || [];
        const counts = {};
        for (const s of seats) counts[s.status] = (counts[s.status] || 0) + 1;
        const avail = seats
          .filter((s) => s.status === 'AVAILABLE')
          .map((s) => ({ address: s.address, price: s.price.value, currency: s.price.currencyCode }))
          .sort((a, b) => a.price - b.price || a.address.localeCompare(b.address));
        const prices = {};
        for (const s of avail) prices[s.price] = (prices[s.price] || 0) + 1;
        sessions.push({
          id,
          time: e.beginning,
          label: fmtDate(e.beginning),
          available: avail.length,
          unavailable: counts.UNAVAILABLE || 0,
          purchased: counts.PURCHASED || 0,
          total: seats.length,
          prices,
          seats: avail,
          watched: WATCHED.includes(id),
        });
      } catch (e) { /* пропускаем упавший сеанс */ }
    }
  }
  await Promise.all(Array.from({ length: 6 }, worker));
  sessions.sort((a, b) => a.time.localeCompare(b.time));
  const totals = sessions.reduce(
    (acc, s) => {
      acc.available += s.available;
      acc.unavailable += s.unavailable;
      acc.purchased += s.purchased;
      acc.total += s.total;
      return acc;
    },
    { available: 0, unavailable: 0, purchased: 0, total: 0 }
  );
  return { updatedAt: new Date().toISOString(), sessions, totals };
}

async function getState(force) {
  if (!force && cache && Date.now() - cacheAt < CACHE_MS) return { ...cache, cached: true };
  if (scanning) return scanning;
  scanning = scan().then((data) => {
    cache = data;
    cacheAt = Date.now();
    scanning = null;
    return { ...data, cached: false };
  }).catch((e) => { scanning = null; throw e; });
  return scanning;
}

// ---------- статус монитора (по логу) ----------

function monitorStatus() {
  let text = '';
  try { text = fs.readFileSync(LOG, 'utf8'); } catch (e) { return { ok: false, ageSec: null, lastLine: 'лог монитора недоступен (на сервере он не запущен)', lastControl: null, lastStart: null, alertsSent: 0, lastAlert: null, logLines: 0 }; }
  const lines = text.split(/\r?\n/).filter(Boolean);
  const last = lines[lines.length - 1] || '';
  const m = last.match(/^\[(\d{2})\.(\d{2})\.(\d{4}), (\d{2}):(\d{2}):(\d{2})\]/);
  let ageSec = null;
  if (m) {
    const t = new Date(+m[3], +m[2] - 1, +m[1], +m[4], +m[5], +m[6]).getTime();
    ageSec = Math.max(0, Math.round((Date.now() - t) / 1000));
  }
  const controls = lines.filter((l) => l.includes('контроль 9 янв'));
  const alertLines = lines.filter((l) => l.includes('каналы:'));
  const lastStart = [...lines].reverse().find((l) => l.includes('=== АЛЕРТ-мониторинг запущен')) || '';
  return {
    ok: ageSec !== null && ageSec < 25 * 60,
    ageSec,
    lastLine: last,
    lastControl: controls[controls.length - 1] || null,
    lastStart,
    alertsSent: alertLines.length,
    lastAlert: alertLines[alertLines.length - 1] || null,
    logLines: lines.length,
  };
}

// ---------- HTTP ----------

const HTML = fs.readFileSync(path.join(__dirname, 'tickets-ui.html'), 'utf8');

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://localhost:${PORT}`);
  try {
    if (url.pathname === '/api/state') {
      const force = url.searchParams.has('force');
      const data = await getState(force);
      const out = { ...data, monitor: monitorStatus() };
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(out));
      return;
    }
    if (url.pathname === '/' || url.pathname === '/index.html') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(HTML);
      return;
    }
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not found');
  } catch (e) {
    res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: String(e && e.message || e) }));
  }
});

server.listen(PORT, HOST, () => {
  console.log(`[${new Date().toLocaleString('ru-RU', { hour12: false })}] UI: http://${HOST === '0.0.0.0' ? 'localhost' : HOST}:${PORT}`);
});
