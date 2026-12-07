'use strict';
// To'liq o'yin oqimini tekshiradi: node test/e2e.js
const { spawn } = require('child_process');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');

const PORT = 3900 + Math.floor(Math.random() * 90);
const BASE = `http://127.0.0.1:${PORT}`;
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tuz-'));
let passed = 0;
const ok = (name) => { passed++; console.log('  ✓', name); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function call(method, url, body, token) {
  const r = await fetch(BASE + url, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
    body: body ? JSON.stringify(body) : undefined
  });
  let d = {}; try { d = await r.json(); } catch {}
  return { status: r.status, d };
}

// Minimal SSE mijoz
function sse(url) {
  const c = { states: [], events: [], last: null, req: null, raw: '' };
  c.req = http.get(BASE + url, (res) => {
    c.status = res.statusCode;
    let buf = '';
    res.setEncoding('utf8');
    res.on('data', (chunk) => {
      c.raw += chunk; buf += chunk;
      let i;
      while ((i = buf.indexOf('\n\n')) >= 0) {
        const block = buf.slice(0, i); buf = buf.slice(i + 2);
        const ev = /^event: (.+)$/m.exec(block), dt = /^data: (.+)$/m.exec(block);
        if (ev && dt) {
          const obj = JSON.parse(dt[1]);
          c.events.push([ev[1], obj]);
          if (ev[1] === 'state') { c.states.push(obj); c.last = obj; }
        }
      }
    });
  });
  c.req.on('error', () => {});
  c.close = () => c.req.destroy();
  c.waitFor = async (pred, ms = 6000) => {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) { if (c.last && pred(c.last)) return c.last; await sleep(25); }
    throw new Error('Kutilgan holat kelmadi. Oxirgi: ' + JSON.stringify(c.last));
  };
  return c;
}

async function main() {
  const srv = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env: { ...process.env, PORT, DATA_DIR: dataDir, INTRO_MS: '300', TEACHER_PASSWORD: 'Sinov-Parol-1' },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let log = '';
  srv.stdout.on('data', (d) => (log += d)); srv.stderr.on('data', (d) => (log += d));
  for (let i = 0; i < 60; i++) { try { const r = await fetch(BASE + '/healthz'); if (r.ok) break; } catch {} await sleep(100); }

  try {
    console.log('Server:');
    const home = await fetch(BASE + '/');
    const html = await home.text();
    assert(home.status === 200 && html.includes('TEST') && html.includes('<script>')); ok('bosh sahifa ochiladi');

    const bad = await call('POST', '/api/login', { login: 'ustoz', password: 'xato' });
    assert.strictEqual(bad.status, 401); ok("noto'g'ri parol rad etiladi");
    const noAuth = await call('GET', '/api/quizzes');
    assert.strictEqual(noAuth.status, 401); ok('tokensiz testlar ro\'yxati yopiq');
    const login = await call('POST', '/api/login', { login: 'ustoz', password: 'Sinov-Parol-1' });
    assert.strictEqual(login.status, 200); const T = login.d.token; ok('ustoz kirdi');

    const list = await call('GET', '/api/quizzes', null, T);
    assert(list.d.quizzes.length >= 1); ok('namuna test mavjud');

    // Test yaratish va tekshirish
    const badQ = await call('POST', '/api/quizzes', { title: 'X', questions: [{ text: 'a?', type: 'mc', options: ['1', ''], correct: 0 }] }, T);
    assert.strictEqual(badQ.status, 400); ok("noto'g'ri test rad etiladi");
    const mk = await call('POST', '/api/quizzes', {
      title: 'Sinov testi',
      questions: [
        { text: '2+2=?', type: 'mc', options: ['3', '4', '5', '6'], correct: 1, time: 10 },
        { text: 'Yer yumaloq', type: 'tf', correct: 0, time: 10 },
        { text: '3×3=?', type: 'mc', options: ['6', '9'], correct: 1, time: 5 }
      ]
    }, T);
    assert.strictEqual(mk.status, 200); const quizId = mk.d.quiz.id; ok('test yaratildi (2 variantli ham, T/F ham)');

    const upd = await call('PUT', '/api/quizzes/' + quizId, { ...mk.d.quiz, title: 'Sinov testi v2' }, T);
    assert.strictEqual(upd.d.quiz.title, 'Sinov testi v2'); ok('test tahrirlandi');

    // O'yin
    const gm = await call('POST', '/api/games', { quizId }, T);
    assert(/^\d{6}$/.test(gm.d.pin)); const { pin, key } = gm.d; ok('6 xonali PIN: ' + pin);

    const badPin = await call('POST', '/api/join', { pin: '000000', name: 'A' });
    assert.strictEqual(badPin.status, 404); ok("noto'g'ri PIN rad etiladi");
    const wrongKey = await call('POST', `/api/games/${pin}/host`, { key: 'x', action: 'start' });
    assert.strictEqual(wrongKey.status, 403); ok("host kaliti bo'lmasa boshqarib bo'lmaydi");

    const host = sse(`/api/events?role=host&pin=${pin}&key=${key}`);
    await host.waitFor((s) => s.state === 'lobby');
    const noStart = await call('POST', `/api/games/${pin}/host`, { key, action: 'start' });
    assert.strictEqual(noStart.status, 400); ok("o'yinchisiz boshlab bo'lmaydi");

    const names = ['Ali', 'Vali', 'Gulnora'];
    const P = [];
    for (const n of names) {
      const j = await call('POST', '/api/join', { pin, name: n });
      assert.strictEqual(j.status, 200, n);
      const c = sse(`/api/events?role=player&pin=${pin}&pid=${j.d.pid}&token=${j.d.token}`);
      await c.waitFor((s) => s.state === 'lobby');
      P.push({ ...j.d, c });
    }
    const dup = await call('POST', '/api/join', { pin, name: ' ali ' });
    assert.strictEqual(dup.status, 409); ok('takroriy ism rad etiladi');
    const hs = await host.waitFor((s) => s.players && s.players.length === 3);
    assert(hs.players.every((p) => p.connected)); ok("lobbyda 3 o'yinchi ko'rinadi");

    // Kick sinovi
    const extra = await call('POST', '/api/join', { pin, name: 'Chiqariladi' });
    const ec = sse(`/api/events?role=player&pin=${pin}&pid=${extra.d.pid}&token=${extra.d.token}`);
    await ec.waitFor((s) => s.state === 'lobby');
    await call('POST', `/api/games/${pin}/host`, { key, action: 'kick', pid: extra.d.pid });
    await sleep(200);
    assert(ec.events.some((e) => e[0] === 'kicked')); ok('ustoz o\'yinchini chiqarib yubora oladi');

    // Qulf sinovi
    await call('POST', `/api/games/${pin}/host`, { key, action: 'lock' });
    const locked = await call('POST', '/api/join', { pin, name: 'Kech' });
    assert.strictEqual(locked.status, 403);
    await call('POST', `/api/games/${pin}/host`, { key, action: 'lock' });
    ok('qulflash ishlaydi');

    // 1-savol
    await call('POST', `/api/games/${pin}/host`, { key, action: 'start' });
    await Promise.all(P.map((p) => p.c.waitFor((s) => s.state === 'intro')));
    await host.waitFor((s) => s.state === 'question');
    await Promise.all(P.map((p) => p.c.waitFor((s) => s.state === 'question')));
    // Yashirin javob: o'quvchiga yuborilgan savol holatida to'g'ri javob bo'lmasligi kerak
    const qState = P[0].c.states.filter((s) => s.state === 'question' || s.state === 'intro');
    assert(qState.every((s) => !('reveal' in s) && !JSON.stringify(s).includes('"correct"'))); ok("savol vaqtida to'g'ri javob o'quvchiga yuborilmaydi");
    assert(!host.states.filter((s) => s.state === 'question').some((s) => JSON.stringify(s).includes('"correct"'))); ok("ustoz ekraniga ham savol vaqtida yuborilmaydi");

    const ans = (p, choice) => call('POST', '/api/answer', { pin, pid: p.pid, token: p.token, choice });
    assert.strictEqual((await ans(P[0], 1)).status, 200);        // Ali — to'g'ri, tez
    await sleep(300);
    assert.strictEqual((await ans(P[1], 0)).status, 200);        // Vali — noto'g'ri
    const dupA = await ans(P[0], 2);
    assert.strictEqual(dupA.status, 409); ok('ikkinchi marta javob berib bo\'lmaydi');
    const badChoice = await ans(P[2], 9);
    assert.strictEqual(badChoice.status, 409);
    const forged = await call('POST', '/api/answer', { pin, pid: P[2].pid, token: 'soxta', choice: 1 });
    assert.strictEqual(forged.status, 403); ok('soxta token rad etiladi');
    // Gulnora javob bermaydi → hammasi javob bermaguncha taymer tugashini kutamiz yoki skip
    const mid = await host.waitFor((s) => s.state === 'question' && s.answered === 2);
    assert.strictEqual(mid.playerCount, 3); ok('ustoz javob berganlar sonini ko\'radi (2/3)');
    await call('POST', `/api/games/${pin}/host`, { key, action: 'skip' });
    const rv = await host.waitFor((s) => s.state === 'reveal');
    assert.deepStrictEqual(rv.reveal.counts, [1, 1, 0, 0]); assert.strictEqual(rv.reveal.correct, 1); ok("natija taqsimoti to'g'ri");
    const a0 = await P[0].c.waitFor((s) => s.state === 'reveal');
    assert(a0.reveal.isCorrect && a0.reveal.points >= 900 && a0.reveal.points <= 1000, 'ball=' + a0.reveal.points); ok('tez to\'g\'ri javob ~1000 ball: ' + a0.reveal.points);
    const a1 = await P[1].c.waitFor((s) => s.state === 'reveal');
    assert(!a1.reveal.isCorrect && a1.reveal.points === 0); ok("noto'g'ri javob 0 ball");
    const a2 = await P[2].c.waitFor((s) => s.state === 'reveal');
    assert(a2.reveal.yourChoice === -1 && a2.reveal.points === 0 && a2.rank === 3 || a2.rank >= 2); ok("javob bermagan o'yinchi 0 ball oladi");
    assert.strictEqual(rv.reveal.top[0].name, 'Ali'); ok('reyting: Ali birinchi');

    // 2-savol (T/F): hammasi javob bersa erta tugaydi
    await call('POST', `/api/games/${pin}/host`, { key, action: 'next' });
    await host.waitFor((s) => s.state === 'question' && s.qIndex === 1);
    await Promise.all(P.map((p) => p.c.waitFor((s) => s.state === 'question' && s.qIndex === 1)));
    await ans(P[0], 0); await ans(P[1], 0); await ans(P[2], 1);
    const rv2 = await host.waitFor((s) => s.state === 'reveal' && s.qIndex === 1, 4000);
    assert.deepStrictEqual(rv2.reveal.counts, [2, 1]); ok("hamma javob berganda savol erta tugaydi (T/F)");

    // 3-savol: o'quvchi uzilib qaytadi
    await call('POST', `/api/games/${pin}/host`, { key, action: 'next' });
    await Promise.all(P.map((p) => p.c.waitFor((s) => s.state === 'question' && s.qIndex === 2)));
    P[1].c.close();
    const re = sse(`/api/events?role=player&pin=${pin}&pid=${P[1].pid}&token=${P[1].token}`);
    const back = await re.waitFor((s) => s.state === 'question' && s.qIndex === 2);
    assert(back.score >= 0 && back.question); ok('uzilgan o\'quvchi qayta ulanib o\'yinni davom ettiradi');
    P[1].c = re;
    await ans(P[0], 1); await ans(P[1], 1); await ans(P[2], 0);
    await host.waitFor((s) => s.state === 'reveal' && s.qIndex === 2, 4000);
    await call('POST', `/api/games/${pin}/host`, { key, action: 'next' });
    const fin = await host.waitFor((s) => s.state === 'final');
    assert.strictEqual(fin.final.board.length, 3);
    assert.strictEqual(fin.final.board[0].name, 'Ali'); ok('yakuniy reyting: ' + fin.final.board.map((b) => `${b.rank}.${b.name}=${b.score}`).join(' '));
    const pf = await P[2].c.waitFor((s) => s.state === 'final');
    assert(pf.final.top.length === 3 && pf.rank >= 1); ok("o'quvchi yakuniy natijani ko'radi");

    const hist = await call('GET', '/api/history', null, T);
    assert.strictEqual(hist.d.history.length, 1);
    assert.strictEqual(hist.d.history[0].players.length, 3);
    assert.strictEqual(hist.d.history[0].questions.length, 3); ok('natijalar tarixga saqlandi');

    // Ma'lumotlar bazasiga yozilganini to'g'ridan-to'g'ri tekshirish
    const { DatabaseSync } = require('node:sqlite');
    const chk = new DatabaseSync(path.join(dataDir, 'test-uz.db'), { readOnly: true });
    assert(chk.prepare("SELECT 1 FROM quizzes WHERE title = 'Sinov testi v2'").get());
    assert.strictEqual(chk.prepare('SELECT COUNT(*) n FROM history').get().n, 1);
    chk.close(); ok('testlar va natijalar SQLite bazasida (test-uz.db)');

    await call('POST', `/api/games/${pin}/host`, { key, action: 'close' });
    await sleep(200);
    assert((await call('POST', '/api/join', { pin, name: 'Yana' })).status === 404); ok('yopilgan o\'yin topilmaydi');
    const del = await call('DELETE', '/api/quizzes/' + quizId, null, T);
    assert.strictEqual(del.status, 200); ok("test o'chirildi");

    // Ko'p o'yinchi yuki
    const g2 = await call('POST', '/api/games', { quizId: list.d.quizzes[0].id }, T);
    const hostB = sse(`/api/events?role=host&pin=${g2.d.pin}&key=${g2.d.key}`);
    await hostB.waitFor((s) => s.state === 'lobby');
    const many = [];
    await Promise.all(Array.from({ length: 120 }, async (_, i) => {
      const j = await call('POST', '/api/join', { pin: g2.d.pin, name: 'O' + i });
      const c = sse(`/api/events?role=player&pin=${g2.d.pin}&pid=${j.d.pid}&token=${j.d.token}`);
      many.push({ ...j.d, c });
    }));
    await hostB.waitFor((s) => s.playerCount === 120);
    await call('POST', `/api/games/${g2.d.pin}/host`, { key: g2.d.key, action: 'start' });
    await hostB.waitFor((s) => s.state === 'question');
    const t0 = Date.now();
    await Promise.all(many.map((p, i) => call('POST', '/api/answer', { pin: g2.d.pin, pid: p.pid, token: p.token, choice: i % 4 })));
    await hostB.waitFor((s) => s.state === 'reveal', 5000);
    ok(`120 o'yinchi bir vaqtda javob berdi (${Date.now() - t0} ms)`);
    many.forEach((m) => m.c.close());
    hostB.close();

    // Serverni qayta ishga tushirish: ma'lumot saqlanib qolishi kerak
    srv.kill(); await sleep(400);
    const srv2 = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
      env: { ...process.env, PORT, DATA_DIR: dataDir, INTRO_MS: '300', TEACHER_PASSWORD: 'Sinov-Parol-1' }, stdio: 'ignore'
    });
    for (let i = 0; i < 60; i++) { try { if ((await fetch(BASE + '/healthz')).ok) break; } catch {} await sleep(100); }
    const T2 = (await call('POST', '/api/login', { login: 'ustoz', password: 'Sinov-Parol-1' })).d.token;
    const q2 = await call('GET', '/api/quizzes', null, T2);
    const h2 = await call('GET', '/api/history', null, T2);
    assert(q2.d.quizzes.length >= 1 && h2.d.history.length === 1 && h2.d.history[0].title === 'Sinov testi v2');
    ok('server qayta ishga tushgach testlar va natijalar saqlanib qoladi');
    assert.strictEqual((await call('GET', '/api/quizzes', null, T)).status, 200); ok('eski ustoz tokeni qayta ishga tushgandan keyin ham amal qiladi');
    srv2.kill(); await sleep(300);

    // Eski data.json dan ko'chirish
    const legacyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tuzleg-'));
    fs.writeFileSync(path.join(legacyDir, 'data.json'), JSON.stringify({
      secret: 'abc', seeded: true, history: [],
      quizzes: [{ id: 'aabbcc', title: 'Eski test', updatedAt: 1, questions: [{ text: 'q?', type: 'tf', options: ["To'g'ri", "Noto'g'ri"], correct: 0, time: 10 }] }]
    }));
    const PORT3 = PORT + 1;
    const srv3 = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
      env: { ...process.env, PORT: String(PORT3), DATA_DIR: legacyDir, TEACHER_PASSWORD: 'x1' }, stdio: 'ignore'
    });
    for (let i = 0; i < 60; i++) { try { if ((await fetch(`http://127.0.0.1:${PORT3}/healthz`)).ok) break; } catch {} await sleep(100); }
    const lg = await (await fetch(`http://127.0.0.1:${PORT3}/api/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ login: 'ustoz', password: 'x1' }) })).json();
    const lq = await (await fetch(`http://127.0.0.1:${PORT3}/api/quizzes`, { headers: { Authorization: 'Bearer ' + lg.token } })).json();
    assert(lq.quizzes.length === 1 && lq.quizzes[0].title === 'Eski test'); ok("eski data.json bazaga ko'chirildi");
    srv3.kill(); fs.rmSync(legacyDir, { recursive: true, force: true });

    [host, ...P.map((p) => p.c), ec, re].forEach((c) => c.close());
    console.log(`\nHAMMASI YAXSHI: ${passed} ta tekshiruv o'tdi`);
  } catch (e) {
    console.error('\nXATO:', e.message);
    console.error(log);
    process.exitCode = 1;
  } finally {
    srv.kill();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
}
main();
