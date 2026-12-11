'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const db = require('./db');

const PORT = Number(process.env.PORT || 3000);
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const PUBLIC_DIR = path.join(__dirname, 'public');
const INTRO_MS = Number(process.env.INTRO_MS || 2500);
const TEACHER_LOGIN = String(process.env.TEACHER_LOGIN || 'ustoz').trim();
const TEACHER_PASSWORD = String(process.env.TEACHER_PASSWORD || 'Ustoz12345!');

if (!process.env.TEACHER_PASSWORD) {
  console.warn(
    "DIQQAT: standart parol ishlatilmoqda. Saytni ishga tushirgach TEACHER_PASSWORD o'zgaruvchisini o'rnating!"
  );
}

let SECRET =
  String(process.env.SESSION_SECRET || process.env.SECRET || '').trim() ||
  crypto.randomBytes(32).toString('hex');
const games = new Map(); // pin -> game state

function uid(len = 8) {
  return crypto.randomBytes(Math.ceil(len / 2)).toString('hex').slice(0, len);
}

function signToken(payloadObj) {
  if (!SECRET || typeof SECRET !== 'string') {
    throw new Error('SECRET kaliti tayyor emas');
  }
  const body = Buffer.from(JSON.stringify(payloadObj)).toString('base64url');
  const sig = crypto.createHmac('sha256', SECRET).update(body).digest('base64url');
  return `${body}.${sig}`;
}

function verifyToken(token) {
  if (!token || typeof token !== 'string' || !SECRET || typeof SECRET !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [body, sig] = parts;
  const expected = crypto.createHmac('sha256', SECRET).update(body).digest('base64url');
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    return JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
}

function getBearer(req) {
  const h = req.headers.authorization || '';
  const m = /^Bearer\s+(.+)$/i.exec(h);
  return m ? m[1].trim() : '';
}

function isAuthed(req) {
  const data = verifyToken(getBearer(req));
  return Boolean(data && data.role === 'teacher' && data.login === TEACHER_LOGIN);
}

function normalizeQuestion(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const text = String(raw.text || '').trim();
  if (!text) return null;
  const type = raw.type === 'tf' ? 'tf' : 'mc';
  let time = Number(raw.time);
  if (!Number.isFinite(time) || time < 5) time = 20;
  if (time > 120) time = 120;

  if (type === 'tf') {
    const correct = Number(raw.correct) === 1 ? 1 : 0;
    return {
      text,
      type: 'tf',
      options: ["To'g'ri", "Noto'g'ri"],
      correct,
      time,
    };
  }

  const opts = Array.isArray(raw.options)
    ? raw.options.map((o) => String(o || '').trim()).filter(Boolean)
    : [];
  if (opts.length < 2 || opts.length > 4) return null;
  const correct = Number(raw.correct);
  if (!Number.isInteger(correct) || correct < 0 || correct >= opts.length) return null;

  return {
    text,
    type: 'mc',
    options: opts,
    correct,
    time,
  };
}

function validateQuizPayload(body) {
  if (!body || typeof body !== 'object') return { error: "Ma'lumot noto'g'ri" };
  const title = String(body.title || '').trim();
  if (!title) return { error: 'Test nomi kiritilishi shart' };
  if (!Array.isArray(body.questions) || body.questions.length === 0) {
    return { error: 'Kamida bitta savol kiriting' };
  }
  const questions = [];
  for (const q of body.questions) {
    const nq = normalizeQuestion(q);
    if (!nq) return { error: "Savollardan biri noto'g'ri to'ldirilgan" };
    questions.push(nq);
  }
  return { title, questions };
}

function sendJson(res, status, obj) {
  const payload = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
    'Cache-Control': 'no-store',
  });
  res.end(payload);
}

function readBody(req, maxBytes = 2 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(new Error("So'rov hajmi juda katta"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error("Noto'g'ri JSON format"));
      }
    });
    req.on('error', reject);
  });
}

function sendSse(clientRes, eventName, dataObj) {
  try {
    clientRes.write(`event: ${eventName}\ndata: ${JSON.stringify(dataObj)}\n\n`);
  } catch {}
}

function computeRankings(game) {
  const list = [...game.players.values()].map((p) => ({
    pid: p.pid,
    name: p.name,
    score: p.score,
    streak: p.streak,
    connected: p.connected,
  }));
  list.sort((a, b) => b.score - a.score || b.streak - a.streak || a.name.localeCompare(b.name));
  let rank = 0;
  let prevScore = null;
  for (let i = 0; i < list.length; i++) {
    if (list[i].score !== prevScore) {
      rank = i + 1;
      prevScore = list[i].score;
    }
    list[i].rank = rank;
  }
  return list;
}

function buildRevealForHost(game, q) {
  const counts = q.options.map(() => 0);
  for (const ans of game.answers.values()) {
    if (ans.choice >= 0 && ans.choice < counts.length) {
      counts[ans.choice]++;
    }
  }
  const board = computeRankings(game);
  return {
    correct: q.correct,
    correctText: q.options[q.correct],
    counts,
    top: board.slice(0, 5),
  };
}

function buildRevealForPlayer(game, q, pid) {
  const ans = game.answers.get(pid);
  const yourChoice = ans ? ans.choice : -1;
  const points = ans ? ans.points : 0;
  const isCorrect = Boolean(ans && ans.isCorrect);
  const board = computeRankings(game);
  const me = board.find((b) => b.pid === pid);
  return {
    yourChoice,
    correct: q.correct,
    isCorrect,
    points,
    rank: me ? me.rank : board.length,
    score: me ? me.score : 0,
    top: board.slice(0, 5),
  };
}

function broadcastGame(game) {
  const board = computeRankings(game);
  const q = game.quiz.questions[game.qIndex] || null;
  const timeLeft =
    game.state === 'question' && game.qEndsAt
      ? Math.max(0, Math.ceil((game.qEndsAt - Date.now()) / 1000))
      : 0;

  for (const hostRes of game.hostClients) {
    const payload = {
      pin: game.pin,
      state: game.state,
      title: game.quiz.title,
      locked: game.locked,
      qIndex: game.qIndex,
      qTotal: game.quiz.questions.length,
      playerCount: game.players.size,
      players: board,
      answered: game.answers.size,
      timeLeft,
    };
    if (q && (game.state === 'intro' || game.state === 'question' || game.state === 'reveal')) {
      payload.question = {
        text: q.text,
        type: q.type,
        options: q.options,
        time: q.time,
      };
    }
    if (game.state === 'reveal' && q) {
      payload.reveal = buildRevealForHost(game, q);
    }
    if (game.state === 'final') {
      payload.final = {
        board,
        top: board.slice(0, 3),
      };
    }
    sendSse(hostRes, 'state', payload);
  }

  for (const [pid, p] of game.players.entries()) {
    const me = board.find((b) => b.pid === pid);
    for (const pRes of p.clients) {
      const payload = {
        pin: game.pin,
        state: game.state,
        title: game.quiz.title,
        pid,
        name: p.name,
        score: p.score,
        streak: p.streak,
        rank: me ? me.rank : 1,
        playerCount: game.players.size,
        qIndex: game.qIndex,
        qTotal: game.quiz.questions.length,
        answered: game.answers.has(pid),
        timeLeft,
      };
      if (q && (game.state === 'intro' || game.state === 'question' || game.state === 'reveal')) {
        payload.question = {
          text: q.text,
          type: q.type,
          options: q.options,
          time: q.time,
        };
      }
      if (game.state === 'reveal' && q) {
        payload.reveal = buildRevealForPlayer(game, q, pid);
      }
      if (game.state === 'final') {
        payload.final = {
          rank: me ? me.rank : 1,
          score: p.score,
          top: board.slice(0, 3),
          board,
        };
      }
      sendSse(pRes, 'state', payload);
    }
  }
}

function clearGameTimers(game) {
  if (game.timer) {
    clearTimeout(game.timer);
    game.timer = null;
  }
  if (game.tickTimer) {
    clearInterval(game.tickTimer);
    game.tickTimer = null;
  }
}

async function finishGameAndSave(game) {
  clearGameTimers(game);
  game.state = 'final';
  broadcastGame(game);

  if (!game.savedHistory) {
    game.savedHistory = true;
    const board = computeRankings(game);
    const entry = {
      id: uid(10),
      pin: game.pin,
      quizId: game.quiz.id,
      title: game.quiz.title,
      date: new Date().toISOString(),
      players: board,
      questions: game.quiz.questions,
    };
    try {
      await db.insertHistory(entry, 200);
    } catch (err) {
      console.error('Tarixni saqlashda xato:', err);
    }
  }
}

function startReveal(game) {
  clearGameTimers(game);
  game.state = 'reveal';
  broadcastGame(game);
}

function startQuestionPhase(game, index) {
  clearGameTimers(game);
  if (index >= game.quiz.questions.length) {
    finishGameAndSave(game);
    return;
  }
  game.qIndex = index;
  game.answers = new Map();
  game.state = 'intro';
  broadcastGame(game);

  game.timer = setTimeout(() => {
    const q = game.quiz.questions[game.qIndex];
    if (!q || game.state !== 'intro') return;
    game.state = 'question';
    game.qStartedAt = Date.now();
    game.qEndsAt = game.qStartedAt + q.time * 1000;
    broadcastGame(game);

    game.tickTimer = setInterval(() => {
      if (game.state !== 'question') return;
      const rem = game.qEndsAt - Date.now();
      if (rem <= 0) {
        startReveal(game);
      } else {
        for (const hostRes of game.hostClients) {
          sendSse(hostRes, 'tick', { timeLeft: Math.ceil(rem / 1000) });
        }
      }
    }, 1000);

    game.timer = setTimeout(() => {
      if (game.state === 'question') {
        startReveal(game);
      }
    }, q.time * 1000 + 50);
  }, INTRO_MS);
}

function closeGame(pin) {
  const game = games.get(pin);
  if (!game) return;
  clearGameTimers(game);
  game.state = 'closed';
  for (const hostRes of game.hostClients) {
    sendSse(hostRes, 'closed', { pin });
    try {
      hostRes.end();
    } catch {}
  }
  for (const p of game.players.values()) {
    for (const pRes of p.clients) {
      sendSse(pRes, 'closed', { pin });
      try {
        pRes.end();
      } catch {}
    }
  }
  games.delete(pin);
}

function generatePin() {
  for (let i = 0; i < 100; i++) {
    const pin = String(Math.floor(100000 + Math.random() * 900000));
    if (!games.has(pin)) return pin;
  }
  return String(Date.now()).slice(-6);
}

function serveStatic(req, res, pathname) {
  let filePath = pathname === '/' ? path.join(PUBLIC_DIR, 'index.html') : path.join(PUBLIC_DIR, pathname);
  const resolved = path.resolve(filePath);
  if (!resolved.startsWith(path.resolve(PUBLIC_DIR))) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }
  if (!fs.existsSync(resolved) || fs.statSync(resolved).isDirectory()) {
    res.writeHead(404);
    res.end('Not found');
    return;
  }
  const ext = path.extname(resolved).toLowerCase();
  const mime =
    {
      '.html': 'text/html; charset=utf-8',
      '.js': 'application/javascript; charset=utf-8',
      '.css': 'text/css; charset=utf-8',
      '.json': 'application/json; charset=utf-8',
      '.svg': 'image/svg+xml',
      '.png': 'image/png',
      '.ico': 'image/x-icon',
    }[ext] || 'application/octet-stream';

  res.writeHead(200, { 'Content-Type': mime });
  fs.createReadStream(resolved).pipe(res);
}

async function handleRequest(req, res) {
  const urlObj = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const pathname = urlObj.pathname;

  if (pathname === '/healthz') {
    return sendJson(res, 200, { ok: true });
  }

  if (pathname === '/api/events' && req.method === 'GET') {
    const role = urlObj.searchParams.get('role');
    const pin = String(urlObj.searchParams.get('pin') || '').trim();
    const game = games.get(pin);
    if (!game) {
      res.writeHead(404);
      res.end("O'yin topilmadi");
      return;
    }

    if (role === 'host') {
      const key = urlObj.searchParams.get('key');
      if (key !== game.hostKey) {
        res.writeHead(403);
        res.end("Ruxsat yo'q");
        return;
      }
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
      });
      res.write('\n');
      game.hostClients.add(res);
      broadcastGame(game);
      req.on('close', () => {
        game.hostClients.delete(res);
      });
      return;
    }

    if (role === 'player') {
      const pid = String(urlObj.searchParams.get('pid') || '');
      const token = String(urlObj.searchParams.get('token') || '');
      const td = verifyToken(token);
      const player = game.players.get(pid);
      if (!td || td.role !== 'player' || td.pin !== pin || td.pid !== pid || !player) {
        res.writeHead(403);
        res.end("Token noto'g'ri");
        return;
      }
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
      });
      res.write('\n');
      player.connected = true;
      player.clients.add(res);
      broadcastGame(game);
      req.on('close', () => {
        player.clients.delete(res);
        if (player.clients.size === 0) {
          player.connected = false;
          broadcastGame(game);
        }
      });
      return;
    }

    res.writeHead(400);
    res.end("Noto'g'ri rol");
    return;
  }

  if (pathname === '/api/login' && req.method === 'POST') {
    try {
      const body = await readBody(req);
      const login = String(body.login || '').trim();
      const password = String(body.password || '');
      if (login !== TEACHER_LOGIN || password !== TEACHER_PASSWORD) {
        return sendJson(res, 401, { error: "Login yoki parol noto'g'ri" });
      }
      const token = signToken({ role: 'teacher', login: TEACHER_LOGIN });
      return sendJson(res, 200, { token, login: TEACHER_LOGIN });
    } catch (err) {
      return sendJson(res, 400, { error: err.message });
    }
  }

  if (pathname === '/api/quizzes') {
    if (!isAuthed(req)) return sendJson(res, 401, { error: 'Avtorizatsiya talab qilinadi' });
    if (req.method === 'GET') {
      const quizzes = await db.listQuizzes();
      return sendJson(res, 200, { quizzes });
    }
    if (req.method === 'POST') {
      try {
        const body = await readBody(req);
        const v = validateQuizPayload(body);
        if (v.error) return sendJson(res, 400, { error: v.error });
        const quiz = {
          id: uid(8),
          title: v.title,
          questions: v.questions,
          updatedAt: Date.now(),
        };
        await db.insertQuiz(quiz);
        return sendJson(res, 200, { quiz });
      } catch (err) {
        return sendJson(res, 400, { error: err.message });
      }
    }
  }

  const quizMatch = /^\/api\/quizzes\/([^/]+)$/.exec(pathname);
  if (quizMatch) {
    if (!isAuthed(req)) return sendJson(res, 401, { error: 'Avtorizatsiya talab qilinadi' });
    const quizId = quizMatch[1];
    if (req.method === 'PUT') {
      try {
        const existing = await db.getQuiz(quizId);
        if (!existing) return sendJson(res, 404, { error: 'Test topilmadi' });
        const body = await readBody(req);
        const v = validateQuizPayload(body);
        if (v.error) return sendJson(res, 400, { error: v.error });
        const updated = {
          id: quizId,
          title: v.title,
          questions: v.questions,
          updatedAt: Date.now(),
        };
        await db.updateQuiz(updated);
        return sendJson(res, 200, { quiz: updated });
      } catch (err) {
        return sendJson(res, 400, { error: err.message });
      }
    }
    if (req.method === 'DELETE') {
      const ok = await db.deleteQuiz(quizId);
      if (!ok) return sendJson(res, 404, { error: 'Test topilmadi' });
      return sendJson(res, 200, { ok: true });
    }
  }

  if (pathname === '/api/history') {
    if (!isAuthed(req)) return sendJson(res, 401, { error: 'Avtorizatsiya talab qilinadi' });
    if (req.method === 'GET') {
      const history = await db.listHistory();
      return sendJson(res, 200, { history });
    }
  }

  const histMatch = /^\/api\/history\/([^/]+)$/.exec(pathname);
  if (histMatch && req.method === 'DELETE') {
    if (!isAuthed(req)) return sendJson(res, 401, { error: 'Avtorizatsiya talab qilinadi' });
    const ok = await db.deleteHistory(histMatch[1]);
    if (!ok) return sendJson(res, 404, { error: 'Yozuv topilmadi' });
    return sendJson(res, 200, { ok: true });
  }

  if (pathname === '/api/games' && req.method === 'POST') {
    if (!isAuthed(req)) return sendJson(res, 401, { error: 'Avtorizatsiya talab qilinadi' });
    try {
      const body = await readBody(req);
      const quiz = await db.getQuiz(body.quizId);
      if (!quiz) return sendJson(res, 404, { error: 'Test topilmadi' });
      const pin = generatePin();
      const hostKey = uid(16);
      const game = {
        pin,
        hostKey,
        quiz,
        state: 'lobby',
        locked: false,
        qIndex: -1,
        qStartedAt: 0,
        qEndsAt: 0,
        players: new Map(),
        answers: new Map(),
        hostClients: new Set(),
        timer: null,
        tickTimer: null,
        savedHistory: false,
      };
      games.set(pin, game);
      return sendJson(res, 200, { pin, key: hostKey, title: quiz.title });
    } catch (err) {
      return sendJson(res, 400, { error: err.message });
    }
  }

  if (pathname === '/api/join' && req.method === 'POST') {
    try {
      const body = await readBody(req);
      const pin = String(body.pin || '').trim();
      const name = String(body.name || '').trim().slice(0, 30);
      const game = games.get(pin);
      if (!game || game.state === 'closed') {
        return sendJson(res, 404, { error: "Bunday PIN-kodli faol o'yin topilmadi" });
      }
      if (!name) {
        return sendJson(res, 400, { error: 'Ismingizni kiriting' });
      }
      if (game.locked) {
        return sendJson(res, 403, { error: "Ustoz o'yinga kirishni qulflab qo'ygan" });
      }
      const lower = name.toLowerCase();
      for (const p of game.players.values()) {
        if (p.name.toLowerCase() === lower) {
          return sendJson(res, 409, { error: 'Bu ism allaqachon band, boshqa ism kiriting' });
        }
      }
      const pid = uid(10);
      const token = signToken({ role: 'player', pin, pid });
      game.players.set(pid, {
        pid,
        name,
        score: 0,
        streak: 0,
        connected: false,
        clients: new Set(),
      });
      broadcastGame(game);
      return sendJson(res, 200, { pid, token, name, pin, title: game.quiz.title });
    } catch (err) {
      return sendJson(res, 400, { error: err.message });
    }
  }

  const hostActionMatch = /^\/api\/games\/(\d{6})\/host$/.exec(pathname);
  if (hostActionMatch && req.method === 'POST') {
    const pin = hostActionMatch[1];
    const game = games.get(pin);
    if (!game) return sendJson(res, 404, { error: "O'yin topilmadi" });
    try {
      const body = await readBody(req);
      if (!body.key || body.key !== game.hostKey) {
        return sendJson(res, 403, { error: "Host kaliti noto'g'ri" });
      }
      const action = body.action;

      if (action === 'start') {
        if (game.state !== 'lobby') {
          return sendJson(res, 400, { error: "O'yin allaqachon boshlangan" });
        }
        if (game.players.size === 0) {
          return sendJson(res, 400, { error: "Kamida bitta o'yinchi kirishini kuting" });
        }
        startQuestionPhase(game, 0);
        return sendJson(res, 200, { ok: true });
      }

      if (action === 'next') {
        if (game.state !== 'reveal') {
          return sendJson(res, 400, { error: "Hozir keyingi bosqichga o'tib bo'lmaydi" });
        }
        startQuestionPhase(game, game.qIndex + 1);
        return sendJson(res, 200, { ok: true });
      }

      if (action === 'skip') {
        if (game.state === 'question' || game.state === 'intro') {
          startReveal(game);
          return sendJson(res, 200, { ok: true });
        }
        return sendJson(res, 400, { error: "Savol o'tkazib yuborilmadi" });
      }

      if (action === 'lock') {
        game.locked = !game.locked;
        broadcastGame(game);
        return sendJson(res, 200, { ok: true, locked: game.locked });
      }

      if (action === 'kick') {
        const pid = String(body.pid || '');
        const p = game.players.get(pid);
        if (!p) return sendJson(res, 404, { error: "O'yinchi topilmadi" });
        for (const pRes of p.clients) {
          sendSse(pRes, 'kicked', { pid });
          try {
            pRes.end();
          } catch {}
        }
        game.players.delete(pid);
        game.answers.delete(pid);
        broadcastGame(game);
        return sendJson(res, 200, { ok: true });
      }

      if (action === 'close') {
        closeGame(pin);
        return sendJson(res, 200, { ok: true });
      }

      return sendJson(res, 400, { error: "Noma'lum amal" });
    } catch (err) {
      return sendJson(res, 400, { error: err.message });
    }
  }

  if (pathname === '/api/answer' && req.method === 'POST') {
    try {
      const body = await readBody(req);
      const pin = String(body.pin || '').trim();
      const pid = String(body.pid || '');
      const token = String(body.token || '');
      const choice = Number(body.choice);

      const game = games.get(pin);
      if (!game) return sendJson(res, 404, { error: "O'yin topilmadi" });

      const td = verifyToken(token);
      const player = game.players.get(pid);
      if (!td || td.role !== 'player' || td.pin !== pin || td.pid !== pid || !player) {
        return sendJson(res, 403, { error: "Token noto'g'ri" });
      }

      if (game.state !== 'question') {
        return sendJson(res, 409, { error: 'Hozir javob qabul qilinmaydi' });
      }
      if (game.answers.has(pid)) {
        return sendJson(res, 409, { error: 'Siz bu savolga javob bergansiz' });
      }

      const q = game.quiz.questions[game.qIndex];
      if (!q || !Number.isInteger(choice) || choice < 0 || choice >= q.options.length) {
        return sendJson(res, 409, { error: "Noto'g'ri variant" });
      }

      const isCorrect = choice === q.correct;
      let points = 0;
      if (isCorrect) {
        const totalMs = Math.max(1, q.time * 1000);
        const elapsedMs = Math.max(0, Math.min(totalMs, Date.now() - game.qStartedAt));
        const speedRatio = 1 - elapsedMs / totalMs;
        const base = Math.round(500 + 500 * speedRatio);
        player.streak += 1;
        const streakBonus = Math.min(200, (player.streak - 1) * 50);
        points = base + streakBonus;
        player.score += points;
      } else {
        player.streak = 0;
      }

      game.answers.set(pid, { choice, isCorrect, points });
      broadcastGame(game);

      if (game.players.size > 0 && game.answers.size >= game.players.size) {
        startReveal(game);
      }

      return sendJson(res, 200, { ok: true, isCorrect, points, score: player.score });
    } catch (err) {
      return sendJson(res, 400, { error: err.message });
    }
  }

  if (req.method === 'GET') {
    return serveStatic(req, res, pathname);
  }

  res.writeHead(404);
  res.end('Not found');
}

async function seedIfNeeded() {
  const seeded = await db.isSeeded();
  if (seeded) return;

  const count = await db.countQuizzes();
  if (count === 0) {
    await db.insertQuiz({
      id: uid(8),
      title: 'Namuna test: Umumiy bilimlar',
      questions: [
        {
          text: "O'zbekiston poytaxti qaysi shahar?",
          type: 'mc',
          options: ['Samarqand', 'Toshkent', 'Buxoro', 'Xiva'],
          correct: 1,
          time: 15,
        },
        {
          text: 'Quyosh Yer atrofida aylanadimi?',
          type: 'tf',
          options: ["To'g'ri", "Noto'g'ri"],
          correct: 1,
          time: 10,
        },
      ],
      updatedAt: Date.now(),
    });
  }
  await db.markSeeded();
}

async function importLegacyIfExists() {
  const legacyFile = path.join(DATA_DIR, 'data.json');
  if (!fs.existsSync(legacyFile)) return;
  try {
    const raw = fs.readFileSync(legacyFile, 'utf8');
    const obj = JSON.parse(raw);
    await db.importLegacy(obj);
    fs.renameSync(legacyFile, `${legacyFile}.imported`);
  } catch (err) {
    console.error("Eski data.json ni ko'chirishda xato:", err);
  }
}

async function startServer() {
  await db.open(DATA_DIR);
  if (typeof db.getSecret === 'function') {
    try {
      const loadedSecret = await db.getSecret();
      if (typeof loadedSecret === 'string' && loadedSecret.trim()) {
        SECRET = loadedSecret.trim();
      }
    } catch (err) {
      console.warn("Bazadan SECRET olinmadi, zaxira kalit ishlatiladi:", err.message);
    }
  }

  await importLegacyIfExists();
  await seedIfNeeded();

  const server = http.createServer((req, res) => {
    handleRequest(req, res).catch((err) => {
      console.error("So'rovni ishlashda xato:", err && err.stack ? err.stack : err);
      if (!res.headersSent) {
        sendJson(res, 500, { error: 'Ichki server xatosi' });
      }
    });
  });

  server.listen(PORT, '0.0.0.0', () => {
    console.log(`TEST.UZ jonli viktorina ishga tushdi: http://localhost:${PORT}`);
    console.log(`Ustoz paneli: http://localhost:${PORT}/#ustoz  (login: ${TEACHER_LOGIN})`);
  });
}

startServer().catch((err) => {
  console.error("Serverni ishga tushirib bo'lmadi:", err && err.stack ? err.stack : err);
  process.exit(1);
});
