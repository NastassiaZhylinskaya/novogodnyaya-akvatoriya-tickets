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

// ---------- встроенный монитор 9 января (работает на Render круглосуточно, пока сервис не спит) ----------
// Включается автоматически на Render (RENDER=1) или явно: MONITOR=1 (отключить: MONITOR=0).
// Уведомления: Telegram (TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID), ntfy (NTFY_TOPIC, NTFY_SERVER).

const MONITOR_ON = process.env.MONITOR === '1' || (process.env.MONITOR !== '0' && !!process.env.RENDER);
const WATCH = [
  { id: 50873, name: '9 янв 11:00' },
  { id: 50874, name: '9 янв 15:00' },
  { id: 50875, name: '9 янв 19:00' },
];
const POLL_MS = Math.max(10, Number(process.env.WATCH_INTERVAL_SEC || 20)) * 1000;

const internal = {
  startedAt: null,
  lastPollAt: null,
  lastLine: '',
  lastControl: null,
  lastControlAt: 0,
  alertsSent: 0,
  lastAlert: null,
  lines: [],
};

function logTime() { return new Date().toLocaleString('ru-RU', { hour12: false }); }
function ilog(text) {
  const line = `[${logTime()}] ${text}`;
  internal.lastLine = line;
  internal.lines.push(line);
  if (internal.lines.length > 50) internal.lines.shift();
  console.log(line);
}

async function sendTelegram(title, message) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  const chatId = process.env.TELEGRAM_CHAT_ID;
  if (!token || !chatId) return 'не настроен';
  try {
    const r = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: chatId, text: `${title}\n\n${message}`, disable_web_page_preview: true }),
      signal: AbortSignal.timeout(8000),
    });
    return r.ok ? 'да' : 'HTTP ' + r.status;
  } catch (e) { return 'ошибка: ' + ((e.cause && e.cause.message) || e.message); }
}

async function sendNtfy(title, message) {
  const topic = process.env.NTFY_TOPIC;
  if (!topic) return 'не настроен';
  const server = (process.env.NTFY_SERVER || 'https://ntfy.sh').replace(/\/$/, '');
  const url = `${server}/${encodeURIComponent(topic)}?title=${encodeURIComponent(title)}&priority=5&tags=ticket`;
  for (let a = 1; a <= 3; a++) {
    try {
      const r = await fetch(url, { method: 'POST', body: message, signal: AbortSignal.timeout(8000) });
      if (r.ok) return 'да';
      if (a === 3) return 'HTTP ' + r.status;
    } catch (e) {
      if (a === 3) return 'ошибка: ' + ((e.cause && e.cause.message) || e.message);
    }
    await new Promise((res) => setTimeout(res, 1000));
  }
}

async function notifyAll(title, message) {
  const [tg, ntfy] = await Promise.all([sendTelegram(title, message), sendNtfy(title, message)]);
  return `telegram=${tg} ntfy=${ntfy}`;
}

async function monitorTick() {
  const lastAvail = internal.lastAvail || (internal.lastAvail = {});
  for (const w of WATCH) {
    try {
      const p = await fetchJson(`${BASE}${w.id}/places?widgetId=9`);
      const seats = p.seats || [];
      const counts = {};
      for (const s of seats) counts[s.status] = (counts[s.status] || 0) + 1;
      const avail = seats
        .filter((s) => s.status === 'AVAILABLE')
        .map((s) => `${s.address} — ${s.price.value} BYN`)
        .sort();
      const prev = lastAvail[w.id];

      if (prev === undefined) {
        ilog(`${w.name}: свободно ${avail.length} | заблокировано ${counts.UNAVAILABLE || 0} | продано ${counts.PURCHASED || 0}`);
        if (process.env.TEST_ALERT_ON_START === '1' && w.id === WATCH[0].id) {
          const res = await notifyAll('Тест алерта (Render)', 'Монитор на сервере запущен и проверяет связь. Сюда придут уведомления о свободных местах на 9 января.');
          ilog('тестовое уведомление: ' + res);
        }
      } else if (prev.join('\n') !== avail.join('\n')) {
        const added = avail.filter((a) => !prev.includes(a));
        const removed = prev.filter((a) => !avail.includes(a));
        if (added.length) {
          ilog(`!!! ${w.name}: появилось мест — ${added.length}`);
          added.forEach((a) => ilog(`   + ${a}`));
          if (removed.length) ilog(`    ${w.name}: ушло мест — ${removed.length}`);
          const res = await notifyAll(`Появились билеты: ${w.name}`, added.join('\n'));
          ilog(`    ${w.name}: итого свободно ${avail.length} | уведомления: ${res}`);
          internal.alertsSent += 1;
          internal.lastAlert = `${w.name}: появилось ${added.length} мест (${logTime()})`;
        } else {
          ilog(`${w.name}: ушло мест — ${removed.length}, итого свободно ${avail.length}`);
        }
      }
      lastAvail[w.id] = avail;
      internal.lastPollAt = Date.now();
    } catch (e) {
      ilog(`${w.name}: ошибка запроса (${e.message})`);
    }
  }
  if (!internal.lastControlAt || Date.now() - internal.lastControlAt > 15 * 60 * 1000) {
    internal.lastControlAt = Date.now();
    internal.lastControl = `контроль 9 января: свободно — ${WATCH.map((w) => `${w.name}: ${(lastAvail[w.id] || []).length}`).join(', ')}`;
    ilog(internal.lastControl);
  }
}

function startMonitor() {
  internal.startedAt = Date.now();
  ilog(`=== встроенный монитор запущен: ${WATCH.map((w) => w.name).join(', ')} | каждые ${POLL_MS / 1000} c`);
  const tick = async () => {
    await monitorTick();
    setTimeout(tick, POLL_MS);
  };
  tick();
}

function internalMonitorStatus() {
  const ageSec = internal.lastPollAt ? Math.max(0, Math.round((Date.now() - internal.lastPollAt) / 1000)) : null;
  return {
    ok: ageSec !== null && ageSec < Math.max(90, POLL_MS / 1000 * 4),
    ageSec,
    lastLine: internal.lastLine,
    lastControl: internal.lastControl,
    lastStart: 'встроенный монитор на сервере',
    alertsSent: internal.alertsSent,
    lastAlert: internal.lastAlert,
    logLines: internal.lines.length,
    log: internal.lines.slice(-12),
  };
}

// ---------- статус монитора (по логу) ----------

function monitorStatus() {
  if (MONITOR_ON) return internalMonitorStatus();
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
    if (url.pathname === '/api/ping') {
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('ok');
      return;
    }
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

// Самопинг: на free-плане Render усыпляет сервис после ~15 мин без HTTP-запросов.
// Раз в 5 минут сервис сам вызывает свой публичный URL (/api/ping).
// Помогает только если Render считает такой запрос входящим — проверяется по логу монитора.
function startSelfPing() {
  const baseUrl = (process.env.RENDER_EXTERNAL_URL || '').replace(/\/$/, '');
  if (process.env.SELF_PING !== '1' || !baseUrl) return;
  const everyMs = Math.max(1, Number(process.env.SELF_PING_MIN || 5)) * 60 * 1000;
  const ping = async () => {
    try {
      const r = await fetch(`${baseUrl}/api/ping`, { signal: AbortSignal.timeout(15000) });
      if (process.env.DEBUG_PING === '1') console.log(`[${logTime()}] self-ping ${baseUrl}/api/ping -> ${r.status}`);
    } catch (e) {
      console.log(`[${logTime()}] self-ping ошибка: ${(e.cause && e.cause.message) || e.message}`);
    }
  };
  setTimeout(ping, 30000);
  setInterval(ping, everyMs);
  console.log(`[${logTime()}] self-ping включён: каждые ${everyMs / 60000} мин -> ${baseUrl}/api/ping`);
}

server.listen(PORT, HOST, () => {
  console.log(`[${new Date().toLocaleString('ru-RU', { hour12: false })}] UI: http://${HOST === '0.0.0.0' ? 'localhost' : HOST}:${PORT}`);
  if (MONITOR_ON) startMonitor();
  startSelfPing();
});
