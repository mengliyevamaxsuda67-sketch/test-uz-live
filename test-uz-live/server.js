'use strict';
/*
 * TEST.UZ — jonli viktorina (Kahoot uslubida)
 * Hech qanday tashqi kutubxona kerak emas: faqat Node.js 18+.
 * Real vaqt aloqasi: Server-Sent Events (SSE). Ma'lumot: SQLite (data/test-uz.db)
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = Number(process.env.PORT) || 3000;
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const DATA_FILE = path.join(DATA_DIR, 'data.json');
const TEACHER_LOGIN = process.env.TEACHER_LOGIN || 'ustoz';
const TEACHER_PASSWORD = process.env.TEACHER_PASSWORD || 'Ustoz12345!';
const INTRO_MS = Number(process.env.INTRO_MS) || 4000; // savol oldidan "tayyor bo'ling" vaqti
const GRACE_MS = 700; // tarmoq kechikishi uchun qo'shimcha vaqt
const MAX_PLAYERS = 300;
const MAX_GAMES = 50;
const TOKEN_TTL_MS = 12 * 3600 * 1000;

/* ------------------------------------------------------------------ */
/* Ma'lumotlar ombori (SQLite, db.js)                                  */
/* ------------------------------------------------------------------ */
const db = require('./db');
let SECRET = '';

function sampleQuiz() {
  return {
    id: crypto.randomBytes(6).toString('hex'),
    title: 'Namuna test: Umumiy bilim',
    questions: [
      { text: "O'zbekistonning poytaxti qaysi shahar?", type: 'mc', options: ['Samarqand', 'Toshkent', 'Buxoro', 'Xiva'], correct: 1, time: 15 },
      { text: 'Yer Quyosh atrofida aylanadi.', type: 'tf', options: ["To'g'ri", "Noto'g'ri"], correct: 0, time: 10 },
      { text: '7 × 8 nechaga teng?', type: 'mc', options: ['54', '56', '58', '64'], correct: 1, time: 15 },
      { text: 'Suv 50 °C da qaynaydi.', type: 'tf', options: ["To'g'ri", "Noto'g'ri"], correct: 1, time: 10 },
      { text: "Quyidagilardan qaysi biri sayyora emas?", type: 'mc', options: ['Mars', 'Venera', 'Oy', 'Yupiter'], correct: 2, time: 20 }
    ],
    updatedAt: Date.now()
  };
}

function loadData() {
  db.open(DATA_DIR);
  SECRET = db.getSecret();
  if (!db.isSeeded()) {
    // Eski versiyadagi data.json bo'lsa, bazaga ko'chiramiz (bir marta)
    let migrated = false;
    try {
      if (fs.existsSync(DATA_FILE)) {
        db.importLegacy(JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')));
        fs.renameSync(DATA_FILE, DATA_FILE + '.eski');
        migrated = true;
        console.log("[data] data.json bazaga ko'chirildi");
      }
    } catch (e) {
      console.error("[data] data.json ni ko'chirib bo'lmadi:", e.message);
    }
    if (!migrated && db.countQuizzes() === 0) db.insertQuiz(sampleQuiz());
    db.markSeeded();
  }
}

/* ------------------------------------------------------------------ */
/* Yordamchi funksiyalar                                               */
/* ------------------------------------------------------------------ */
const clean = (s, max) =>
  String(s == null ? '' : s).replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);

function safeEq(a, b) {
  const ha = crypto.createHash('sha256').update(String(a)).digest();
  const hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}

function signToken(payload) {
  const b = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const s = crypto.createHmac('sha256', SECRET).update(b).digest('base64url');
  return b + '.' + s;
}
function verifyToken(tok) {
  if (typeof tok !== 'string') return null;
  const i = tok.indexOf('.');
  if (i < 1) return null;
  const b = tok.slice(0, i);
  const s = tok.slice(i + 1);
  const exp = crypto.createHmac('sha256', SECRET).update(b).digest('base64url');
  if (s.length !== exp.length || !crypto.timingSafeEqual(Buffer.from(s), Buffer.from(exp))) return null;
  try {
    const p = JSON.parse(Buffer.from(b, 'base64url').toString());
    if (!p.exp || p.exp < Date.now()) return null;
    return p;
  } catch { return null; }
}
function isTeacher(req) {
  const h = req.headers['authorization'] || '';
  const m = /^Bearer (.+)$/.exec(h);
  return !!(m && verifyToken(m[1]));
}

const MAX_BODY = 2 * 1024 * 1024;
function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) { reject(Object.assign(new Error("So'rov juda katta"), { status: 413 })); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch { reject(Object.assign(new Error("Noto'g'ri JSON"), { status: 400 })); }
    });
    req.on('error', reject);
  });
}
function json(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(body);
}
const fail = (status, message) => Object.assign(new Error(message), { status });

function clientIp(req) {
  const xf = req.headers['x-forwarded-for'];
  if (xf) return String(xf).split(',')[0].trim();
  return req.socket.remoteAddress || 'unknown';
}

/* Login urinishlarini cheklash */
const loginFails = new Map();
function loginBlocked(ip) {
  const r = loginFails.get(ip);
  if (!r) return false;
  if (Date.now() - r.first > 10 * 60 * 1000) { loginFails.delete(ip); return false; }
  return r.count >= 10;
}
function loginFailed(ip) {
  const r = loginFails.get(ip);
  if (!r || Date.now() - r.first > 10 * 60 * 1000) loginFails.set(ip, { count: 1, first: Date.now() });
  else r.count++;
}

/* ------------------------------------------------------------------ */
/* Test tekshiruvi                                                     */
/* ------------------------------------------------------------------ */
function sanitizeQuiz(b) {
  b = b || {};
  const title = clean(b.title, 100);
  if (!title) return { error: 'Test nomini kiriting' };
  if (!Array.isArray(b.questions) || !b.questions.length) return { error: "Kamida 1 ta savol qo'shing" };
  if (b.questions.length > 100) return { error: "Savollar soni 100 tadan oshmasligi kerak" };
  const qs = [];
  for (let i = 0; i < b.questions.length; i++) {
    const q = b.questions[i] || {};
    const n = i + 1;
    const text = clean(q.text, 300);
    if (!text) return { error: `${n}-savol matni bo'sh` };
    const type = q.type === 'tf' ? 'tf' : 'mc';
    let options;
    if (type === 'tf') {
      options = ["To'g'ri", "Noto'g'ri"];
    } else {
      options = (Array.isArray(q.options) ? q.options : []).slice(0, 4).map((o) => clean(o, 100));
      if (options.length < 2 || options.some((o) => !o)) {
        return { error: `${n}-savolda kamida 2 ta to'ldirilgan variant bo'lishi kerak` };
      }
    }
    const correct = Number(q.correct);
    if (!Number.isInteger(correct) || correct < 0 || correct >= options.length) {
      return { error: `${n}-savolda to'g'ri javob belgilanmagan` };
    }
    let time = Math.round(Number(q.time));
    if (!(time >= 5 && time <= 120)) time = 20;
    qs.push({ text, type, options, correct, time });
  }
  return { quiz: { title, questions: qs } };
}

/* ------------------------------------------------------------------ */
/* O'yin mantig'i                                                      */
/* ------------------------------------------------------------------ */
const games = new Map();

function newPin() {
  for (let i = 0; i < 100; i++) {
    const p = String(crypto.randomInt(100000, 1000000));
    if (!games.has(p)) return p;
  }
  return null;
}

function createGame(quiz) {
  const pin = newPin();
  if (!pin) return null;
  const g = {
    pin,
    hostKey: crypto.randomBytes(16).toString('hex'),
    quizId: quiz.id,
    quiz: JSON.parse(JSON.stringify(quiz)),
    state: 'lobby', // lobby | intro | question | reveal | final
    qIndex: -1,
    players: new Map(),
    names: new Set(),
    hostClients: new Set(),
    locked: false,
    endsAt: 0,
    qStart: 0,
    timer: null,
    counts: [],
    created: Date.now(),
    lastActive: Date.now(),
    finalAt: 0,
    recorded: false,
    hostPushTimer: null
  };
  games.set(pin, g);
  return g;
}

function destroyGame(g, reason) {
  clearTimeout(g.timer);
  clearTimeout(g.hostPushTimer);
  const ev = reason || 'closed';
  for (const r of g.hostClients) { send(r, ev, {}); try { r.end(); } catch {} }
  for (const p of g.players.values()) {
    for (const r of p.clients) { send(r, ev, {}); try { r.end(); } catch {} }
    p.clients.clear();
  }
  g.hostClients.clear();
  games.delete(g.pin);
}

function ranked(g) {
  return [...g.players.values()].sort((a, b) => b.score - a.score || a.joinedAt - b.joinedAt);
}
function rankMap(g) {
  const list = ranked(g);
  const m = new Map();
  list.forEach((p, i) => m.set(p.id, { rank: i + 1, aboveScore: i > 0 ? list[i - 1].score : null }));
  return m;
}
const correctCount = (p) => p.answers.reduce((n, a) => n + (a && a.correct ? 1 : 0), 0);

function hostView(g) {
  const total = g.quiz.questions.length;
  const q = g.qIndex >= 0 ? g.quiz.questions[g.qIndex] : null;
  const v = {
    role: 'host', pin: g.pin, state: g.state, title: g.quiz.title, total, qIndex: g.qIndex,
    now: Date.now(), locked: g.locked, playerCount: g.players.size
  };
  if (g.state === 'lobby') {
    v.players = [...g.players.values()].map((p) => ({ id: p.id, name: p.name, connected: p.connected }));
  }
  if (q && (g.state === 'intro' || g.state === 'question' || g.state === 'reveal')) {
    v.question = { text: q.text, type: q.type, options: q.options, time: q.time };
    v.endsAt = g.endsAt;
  }
  if (g.state === 'question') {
    let answered = 0;
    for (const p of g.players.values()) if (p.answers[g.qIndex]) answered++;
    v.answered = answered;
  }
  if (g.state === 'reveal') {
    v.reveal = {
      correct: q.correct,
      counts: g.counts,
      top: ranked(g).slice(0, 5).map((p) => ({ name: p.name, score: p.score, streak: p.streak })),
      last: g.qIndex === total - 1
    };
  }
  if (g.state === 'final') {
    v.final = {
      board: ranked(g).map((p, i) => ({ rank: i + 1, name: p.name, score: p.score, correct: correctCount(p) }))
    };
  }
  return v;
}

function playerView(g, p, rk) {
  rk = rk || rankMap(g);
  const info = rk.get(p.id) || { rank: 0, aboveScore: null };
  const total = g.quiz.questions.length;
  const q = g.qIndex >= 0 ? g.quiz.questions[g.qIndex] : null;
  const v = {
    role: 'player', pin: g.pin, state: g.state, name: p.name, score: p.score, rank: info.rank,
    streak: p.streak, total, qIndex: g.qIndex, now: Date.now()
  };
  if (g.state === 'intro' && q) {
    v.question = { text: q.text, type: q.type };
    v.endsAt = g.endsAt;
  }
  if (g.state === 'question' && q) {
    // To'g'ri javob bu yerda YUBORILMAYDI
    v.question = { text: q.text, type: q.type, options: q.options, time: q.time };
    v.endsAt = g.endsAt;
    const a = p.answers[g.qIndex];
    v.answered = !!a;
    v.choice = a ? a.choice : -1;
  }
  if (g.state === 'reveal' && q) {
    const a = p.answers[g.qIndex];
    v.question = { text: q.text, type: q.type, options: q.options };
    v.reveal = {
      correct: q.correct,
      yourChoice: a ? a.choice : -1,
      isCorrect: !!(a && a.correct),
      points: a ? a.points : 0,
      behind: info.aboveScore != null ? info.aboveScore - p.score : 0,
      last: g.qIndex === total - 1
    };
  }
  if (g.state === 'final') {
    v.final = {
      correct: correctCount(p),
      playerCount: g.players.size,
      top: ranked(g).slice(0, 3).map((x) => ({ name: x.name, score: x.score }))
    };
  }
  return v;
}

function send(res, event, obj) {
  try { res.write(`event: ${event}\ndata: ${JSON.stringify(obj)}\n\n`); } catch { /* yopilgan */ }
}
function pushHost(g) {
  if (!g.hostClients.size) return;
  const v = hostView(g);
  for (const r of g.hostClients) send(r, 'state', v);
}
function scheduleHostPush(g) {
  if (g.hostPushTimer) return;
  g.hostPushTimer = setTimeout(() => { g.hostPushTimer = null; pushHost(g); }, 150);
}
function pushPlayer(g, p, rk) {
  if (!p.clients.size) return;
  const v = playerView(g, p, rk);
  for (const r of p.clients) send(r, 'state', v);
}
function pushAll(g) {
  g.lastActive = Date.now();
  pushHost(g);
  const rk = rankMap(g);
  for (const p of g.players.values()) pushPlayer(g, p, rk);
}

function startIntro(g) {
  clearTimeout(g.timer);
  g.qIndex++;
  g.state = 'intro';
  g.endsAt = Date.now() + INTRO_MS;
  g.counts = [];
  pushAll(g);
  g.timer = setTimeout(() => startQuestion(g), INTRO_MS);
}
function startQuestion(g) {
  if (g.state !== 'intro') return;
  clearTimeout(g.timer);
  const q = g.quiz.questions[g.qIndex];
  g.state = 'question';
  g.qStart = Date.now();
  g.endsAt = g.qStart + q.time * 1000;
  pushAll(g);
  g.timer = setTimeout(() => endQuestion(g), q.time * 1000 + GRACE_MS);
}
function endQuestion(g) {
  if (g.state !== 'question') return;
  clearTimeout(g.timer);
  const q = g.quiz.questions[g.qIndex];
  const counts = new Array(q.options.length).fill(0);
  for (const p of g.players.values()) {
    const a = p.answers[g.qIndex];
    if (!a) {
      p.answers[g.qIndex] = { choice: -1, points: 0, correct: false, ms: q.time * 1000 };
      p.streak = 0;
    } else if (a.choice >= 0) {
      counts[a.choice]++;
    }
  }
  g.counts = counts;
  g.state = 'reveal';
  g.endsAt = 0;
  pushAll(g);
}
function finishGame(g) {
  if (g.state === 'question') endQuestion(g);
  clearTimeout(g.timer);
  g.state = 'final';
  g.finalAt = Date.now();
  g.endsAt = 0;
  recordHistory(g);
  pushAll(g);
}
function recordHistory(g) {
  if (g.recorded || g.players.size === 0 || g.qIndex < 0) return;
  g.recorded = true;
  const board = ranked(g);
  const questions = g.quiz.questions.map((q, i) => {
    let n = 0, ok = 0;
    for (const p of g.players.values()) {
      const a = p.answers[i];
      if (a) { n++; if (a.correct) ok++; }
    }
    return { text: q.text, answeredBy: n, correctBy: ok };
  });
  db.insertHistory({
    id: crypto.randomBytes(6).toString('hex'),
    date: new Date().toISOString(),
    title: g.quiz.title,
    pin: g.pin,
    questionCount: g.quiz.questions.length,
    players: board.map((p, i) => ({
      rank: i + 1, name: p.name, score: p.score, correct: correctCount(p),
      answered: p.answers.reduce((n, a) => n + (a && a.choice >= 0 ? 1 : 0), 0)
    })),
    questions
  }, 200);
}

function submitAnswer(g, p, choice) {
  if (g.state !== 'question') return 'closed';
  if (p.answers[g.qIndex]) return 'dup';
  const q = g.quiz.questions[g.qIndex];
  if (!Number.isInteger(choice) || choice < 0 || choice >= q.options.length) return 'bad';
  const now = Date.now();
  if (now > g.endsAt + GRACE_MS) return 'late';
  const ms = Math.min(Math.max(now - g.qStart, 0), q.time * 1000);
  const correct = choice === q.correct;
  let points = 0;
  if (correct) {
    p.streak++;
    const base = Math.round(1000 * (1 - (ms / (q.time * 1000)) / 2)); // 1000 → 500
    const bonus = Math.min(p.streak - 1, 5) * 50;
    points = base + bonus;
    p.score += points;
  } else {
    p.streak = 0;
  }
  p.answers[g.qIndex] = { choice, points, correct, ms };
  pushPlayer(g, p);
  scheduleHostPush(g);
  let pending = 0;
  for (const pl of g.players.values()) if (pl.connected && !pl.answers[g.qIndex]) pending++;
  if (pending === 0) {
    clearTimeout(g.timer);
    g.timer = setTimeout(() => endQuestion(g), 500);
  }
  return 'ok';
}

function removePlayer(g, p, event) {
  g.players.delete(p.id);
  g.names.delete(p.name.toLowerCase());
  for (const r of p.clients) { send(r, event, {}); try { r.end(); } catch {} }
  p.clients.clear();
}

function hostAction(g, action, body) {
  g.lastActive = Date.now();
  switch (action) {
    case 'start':
      if (g.state !== 'lobby') throw fail(400, "O'yin allaqachon boshlangan");
      if (g.players.size === 0) throw fail(400, "Hali hech kim qo'shilmagan");
      startIntro(g);
      break;
    case 'skip':
      if (g.state === 'question') endQuestion(g);
      else if (g.state === 'intro') startQuestion(g);
      break;
    case 'next':
      if (g.state !== 'reveal') throw fail(400, "Hozir keyingi savolga o'tib bo'lmaydi");
      if (g.qIndex + 1 < g.quiz.questions.length) startIntro(g);
      else finishGame(g);
      break;
    case 'end':
      if (g.state !== 'final') finishGame(g);
      break;
    case 'lock':
      g.locked = !g.locked;
      pushHost(g);
      break;
    case 'kick': {
      const p = g.players.get(String(body.pid || ''));
      if (!p) throw fail(404, "O'yinchi topilmadi");
      removePlayer(g, p, 'kicked');
      scheduleHostPush(g);
      break;
    }
    case 'close':
      destroyGame(g, 'closed');
      break;
    default:
      throw fail(400, "Noma'lum amal");
  }
}

setInterval(() => {
  const now = Date.now();
  for (const g of games.values()) {
    if (now - g.lastActive > 3 * 3600 * 1000 || (g.state === 'final' && now - g.finalAt > 3600 * 1000)) {
      destroyGame(g, 'closed');
    }
  }
}, 60 * 1000).unref();

/* ------------------------------------------------------------------ */
/* SSE ulanish                                                         */
/* ------------------------------------------------------------------ */
function openStream(req, res, g, role, p) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no'
  });
  res.write('retry: 2000\n\n');
  req.socket.setTimeout(0);
  req.socket.setNoDelay(true);
  const hb = setInterval(() => { try { res.write(': ping\n\n'); } catch {} }, 15000);
  if (role === 'host') {
    g.hostClients.add(res);
    send(res, 'state', hostView(g));
  } else {
    p.clients.add(res);
    p.connected = true;
    send(res, 'state', playerView(g, p));
    scheduleHostPush(g);
  }
  req.on('close', () => {
    clearInterval(hb);
    if (role === 'host') {
      g.hostClients.delete(res);
    } else {
      p.clients.delete(res);
      if (p.clients.size === 0 && p.connected) {
        p.connected = false;
        if (g.state === 'question') {
          // Ulanishi uzilgan o'yinchi kutilmasin
          let pending = 0;
          for (const pl of g.players.values()) if (pl.connected && !pl.answers[g.qIndex]) pending++;
          if (pending === 0 && g.players.size > 0 && games.has(g.pin)) {
            clearTimeout(g.timer);
            g.timer = setTimeout(() => endQuestion(g), 500);
          }
        }
        scheduleHostPush(g);
      }
    }
  });
}

function authGame(url) {
  const g = games.get(String(url.searchParams.get('pin') || ''));
  if (!g) throw fail(404, "O'yin topilmadi yoki tugagan");
  const role = url.searchParams.get('role');
  if (role === 'host') {
    if (!safeEq(url.searchParams.get('key') || '', g.hostKey)) throw fail(403, 'Ruxsat yo\'q');
    return { g, role };
  }
  const p = g.players.get(String(url.searchParams.get('pid') || ''));
  if (!p || !safeEq(url.searchParams.get('token') || '', p.token)) throw fail(404, "O'yinchi topilmadi");
  return { g, role: 'player', p };
}

/* ------------------------------------------------------------------ */
/* API                                                                 */
/* ------------------------------------------------------------------ */
async function api(req, res, url, p) {
  const m = req.method;

  if (m === 'GET' && p === '/api/events') {
    const a = authGame(url);
    return openStream(req, res, a.g, a.role, a.p);
  }
  if (m === 'GET' && p === '/api/check') {
    authGame(url);
    return json(res, 200, { ok: true });
  }

  /* ---- O'quvchi ---- */
  if (m === 'POST' && p === '/api/join') {
    const b = await readBody(req);
    const g = games.get(String(b.pin || '').trim());
    if (!g) throw fail(404, "Bunday PIN-kodli o'yin topilmadi");
    const name = clean(b.name, 20);
    if (!name) throw fail(400, 'Ismingizni kiriting');
    if (g.state === 'final') throw fail(400, "Bu o'yin tugagan");
    if (g.locked) throw fail(403, "O'yin qulflangan, yangi o'yinchi qo'shilmaydi");
    if (g.players.size >= MAX_PLAYERS) throw fail(403, "O'yin to'lgan");
    if (g.names.has(name.toLowerCase())) throw fail(409, 'Bu ism band, boshqa ism tanlang');
    const pl = {
      id: crypto.randomBytes(6).toString('hex'),
      token: crypto.randomBytes(16).toString('hex'),
      name, score: 0, streak: 0, answers: [],
      clients: new Set(), connected: false, joinedAt: Date.now()
    };
    g.players.set(pl.id, pl);
    g.names.add(name.toLowerCase());
    g.lastActive = Date.now();
    scheduleHostPush(g);
    return json(res, 200, { pin: g.pin, pid: pl.id, token: pl.token, name });
  }
  if (m === 'POST' && p === '/api/answer') {
    const b = await readBody(req);
    const g = games.get(String(b.pin || ''));
    if (!g) throw fail(404, "O'yin topilmadi");
    const pl = g.players.get(String(b.pid || ''));
    if (!pl || !safeEq(b.token || '', pl.token)) throw fail(403, 'Ruxsat yo\'q');
    const r = submitAnswer(g, pl, Number(b.choice));
    if (r === 'ok') return json(res, 200, { ok: true });
    const msg = { closed: 'Hozir javob berib bo\'lmaydi', dup: 'Siz allaqachon javob bergansiz', late: 'Vaqt tugadi', bad: "Noto'g'ri variant" }[r];
    throw fail(409, msg);
  }

  /* ---- Ustoz: kirish ---- */
  if (m === 'POST' && p === '/api/login') {
    const ip = clientIp(req);
    if (loginBlocked(ip)) throw fail(429, "Juda ko'p urinish. 10 daqiqadan keyin qayta urinib ko'ring");
    const b = await readBody(req);
    const okLogin = safeEq(String(b.login || '').trim(), TEACHER_LOGIN);
    const okPass = safeEq(String(b.password || ''), TEACHER_PASSWORD);
    if (!(okLogin && okPass)) {
      loginFailed(ip);
      throw fail(401, "Login yoki parol noto'g'ri");
    }
    return json(res, 200, { token: signToken({ r: 'teacher', exp: Date.now() + TOKEN_TTL_MS }) });
  }

  /* ---- Ustoz: host amallari (o'yin kaliti bilan) ---- */
  let mm;
  if (m === 'POST' && (mm = /^\/api\/games\/(\d{6})\/host$/.exec(p))) {
    const b = await readBody(req);
    const g = games.get(mm[1]);
    if (!g) throw fail(404, "O'yin topilmadi yoki tugagan");
    if (!safeEq(String(b.key || ''), g.hostKey)) throw fail(403, "Ruxsat yo'q");
    hostAction(g, String(b.action || ''), b);
    return json(res, 200, { ok: true });
  }

  /* ---- Quyidagilar faqat ustoz uchun ---- */
  if (!isTeacher(req)) throw fail(401, 'Avval ustoz sifatida kiring');

  if (m === 'GET' && p === '/api/quizzes') return json(res, 200, { quizzes: db.listQuizzes() });
  if (m === 'POST' && p === '/api/quizzes') {
    const r = sanitizeQuiz(await readBody(req));
    if (r.error) throw fail(400, r.error);
    if (db.countQuizzes() >= 200) throw fail(400, "Testlar soni 200 tadan oshmasligi kerak");
    const quiz = { id: crypto.randomBytes(6).toString('hex'), ...r.quiz, updatedAt: Date.now() };
    db.insertQuiz(quiz);
    return json(res, 200, { quiz });
  }
  if ((mm = /^\/api\/quizzes\/([a-f0-9]+)$/.exec(p))) {
    if (!db.getQuiz(mm[1])) throw fail(404, 'Test topilmadi');
    if (m === 'PUT') {
      const r = sanitizeQuiz(await readBody(req));
      if (r.error) throw fail(400, r.error);
      const quiz = { id: mm[1], ...r.quiz, updatedAt: Date.now() };
      db.updateQuiz(quiz);
      return json(res, 200, { quiz });
    }
    if (m === 'DELETE') {
      db.deleteQuiz(mm[1]);
      return json(res, 200, { ok: true });
    }
  }

  if (m === 'GET' && p === '/api/games') {
    const list = [...games.values()].map((g) => ({
      pin: g.pin, key: g.hostKey, title: g.quiz.title, state: g.state, players: g.players.size
    }));
    return json(res, 200, { games: list });
  }
  if (m === 'POST' && p === '/api/games') {
    const b = await readBody(req);
    const quiz = db.getQuiz(b.quizId);
    if (!quiz) throw fail(404, 'Test topilmadi');
    if (games.size >= MAX_GAMES) throw fail(429, "Faol o'yinlar juda ko'p");
    const g = createGame(quiz);
    if (!g) throw fail(503, 'PIN yaratib bo\'lmadi, qayta urinib ko\'ring');
    return json(res, 200, { pin: g.pin, key: g.hostKey });
  }

  if (m === 'GET' && p === '/api/history') return json(res, 200, { history: db.listHistory() });
  if (m === 'DELETE' && (mm = /^\/api\/history\/([a-f0-9]+)$/.exec(p))) {
    if (!db.deleteHistory(mm[1])) throw fail(404, 'Topilmadi');
    return json(res, 200, { ok: true });
  }

  throw fail(404, 'Topilmadi');
}

/* ------------------------------------------------------------------ */
/* HTTP server                                                         */
/* ------------------------------------------------------------------ */
const INDEX_FILE = path.join(__dirname, 'public', 'index.html');
const CSP = "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'";

const server = http.createServer(async (req, res) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  try {
    const url = new URL(req.url, 'http://localhost');
    const p = url.pathname;
    if (req.method === 'GET' && (p === '/' || p === '/index.html')) {
      const html = fs.readFileSync(INDEX_FILE);
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-cache',
        'Content-Security-Policy': CSP
      });
      return res.end(html);
    }
    if (p === '/favicon.ico') { res.writeHead(204); return res.end(); }
    if (p === '/healthz') return json(res, 200, { ok: true, games: games.size });
    if (p.startsWith('/api/')) return await api(req, res, url, p);
    return json(res, 404, { error: 'Topilmadi' });
  } catch (e) {
    const status = e.status || 500;
    if (status === 500) console.error('[xato]', e);
    if (!res.headersSent) json(res, status, { error: status === 500 ? 'Server xatosi' : e.message });
    else try { res.end(); } catch {}
  }
});

process.on('uncaughtException', (e) => console.error('[uncaught]', e));
process.on('unhandledRejection', (e) => console.error('[unhandled]', e));
function shutdown() { db.close(); process.exit(0); }
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

loadData();
server.listen(PORT, () => {
  console.log(`TEST.UZ jonli viktorina ishga tushdi: http://localhost:${PORT}`);
  console.log(`Ustoz paneli: http://localhost:${PORT}/#ustoz   (login: ${TEACHER_LOGIN})`);
  if (!process.env.TEACHER_PASSWORD) {
    console.log("DIQQAT: standart parol ishlatilmoqda. Internetga qo'ymasdan oldin TEACHER_PASSWORD o'zgaruvchisini o'rnating!");
  }
});

module.exports = { server };
