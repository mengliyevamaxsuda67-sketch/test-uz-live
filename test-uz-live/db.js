'use strict';

/*
 * Ma'lumotlar bazasi — Turso (libSQL) orqali.
 * Muhit o'zgaruvchilari:
 *   TURSO_DATABASE_URL  — masalan: libsql://...turso.io
 *   TURSO_AUTH_TOKEN    — Turso auth token
 * Agar TURSO_DATABASE_URL berilmasa, lokal fayl bazasiga ulanadi: <DATA_DIR>/test-uz.db
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { createClient } = require('@libsql/client');

let client = null;

async function open(dir = 'data') {
  const url = process.env.TURSO_DATABASE_URL;
  const authToken = process.env.TURSO_AUTH_TOKEN;

  if (url) {
    client = createClient({
      url: url.trim(),
      authToken: authToken ? authToken.trim() : undefined,
    });
  } else {
    fs.mkdirSync(dir, { recursive: true });
    const dbPath = path.join(dir, 'test-uz.db').replace(/\\/g, '/');
    client = createClient({
      url: `file:${dbPath}`,
    });
  }

  await client.batch(
    [
      `CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS quizzes (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        id TEXT NOT NULL UNIQUE,
        title TEXT NOT NULL,
        questions TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS history (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        id TEXT NOT NULL UNIQUE,
        date TEXT NOT NULL,
        data TEXT NOT NULL
      )`,
    ],
    'write'
  );
}

async function getSetting(key) {
  const res = await client.execute({
    sql: 'SELECT value FROM settings WHERE key = ?',
    args: [String(key)],
  });
  const row = res.rows && res.rows[0];
  return row ? String(row.value) : null;
}

async function setSetting(key, value) {
  await client.execute({
    sql: `INSERT INTO settings (key, value) VALUES (?, ?)
          ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    args: [String(key), String(value)],
  });
}

async function getSecret() {
  let s = await getSetting('secret');
  if (!s) {
    s = crypto.randomBytes(32).toString('hex');
    await setSetting('secret', s);
  }
  return s;
}

async function isSeeded() {
  return (await getSetting('seeded')) === '1';
}

async function markSeeded() {
  await setSetting('seeded', '1');
}

function rowToQuiz(r) {
  return {
    id: String(r.id),
    title: String(r.title),
    questions: JSON.parse(String(r.questions)),
    updatedAt: Number(r.updated_at),
  };
}

async function listQuizzes() {
  const res = await client.execute('SELECT * FROM quizzes ORDER BY seq DESC');
  return (res.rows || []).map(rowToQuiz);
}

async function getQuiz(id) {
  const res = await client.execute({
    sql: 'SELECT * FROM quizzes WHERE id = ?',
    args: [String(id)],
  });
  const row = res.rows && res.rows[0];
  return row ? rowToQuiz(row) : null;
}

async function countQuizzes() {
  const res = await client.execute('SELECT COUNT(*) AS n FROM quizzes');
  const row = res.rows && res.rows[0];
  return row ? Number(row.n) : 0;
}

async function insertQuiz(q) {
  await client.execute({
    sql: `INSERT INTO quizzes (id, title, questions, updated_at)
          VALUES (?, ?, ?, ?)`,
    args: [
      String(q.id),
      String(q.title),
      JSON.stringify(q.questions || []),
      Number(q.updatedAt || Date.now()),
    ],
  });
}

async function updateQuiz(q) {
  await client.execute({
    sql: `UPDATE quizzes
          SET title = ?, questions = ?, updated_at = ?
          WHERE id = ?`,
    args: [
      String(q.title),
      JSON.stringify(q.questions || []),
      Number(q.updatedAt || Date.now()),
      String(q.id),
    ],
  });
}

async function deleteQuiz(id) {
  const res = await client.execute({
    sql: 'DELETE FROM quizzes WHERE id = ?',
    args: [String(id)],
  });
  return Number(res.rowsAffected || 0) > 0;
}

async function listHistory() {
  const res = await client.execute('SELECT data FROM history ORDER BY seq DESC');
  return (res.rows || []).map((r) => JSON.parse(String(r.data)));
}

async function insertHistory(e, keep = 200) {
  const limit = Number(keep || 200);
  await client.execute({
    sql: 'INSERT INTO history (id, date, data) VALUES (?, ?, ?)',
    args: [String(e.id), String(e.date), JSON.stringify(e)],
  });
  await client.execute({
    sql: `DELETE FROM history
          WHERE seq NOT IN (
            SELECT seq FROM history ORDER BY seq DESC LIMIT ?
          )`,
    args: [limit],
  });
}

async function deleteHistory(id) {
  const res = await client.execute({
    sql: 'DELETE FROM history WHERE id = ?',
    args: [String(id)],
  });
  return Number(res.rowsAffected || 0) > 0;
}

/* Eski data.json faylidan bir martalik ko'chirish */
async function importLegacy(obj) {
  if (!obj || typeof obj !== 'object') return;
  if (obj.secret && !(await getSetting('secret'))) {
    await setSetting('secret', String(obj.secret));
  }
  for (const q of [...(obj.quizzes || [])].reverse()) {
    await insertQuiz(q);
  }
  for (const e of [...(obj.history || [])].reverse()) {
    await insertHistory(e, 200);
  }
}

async function close() {
  if (client && typeof client.close === 'function') {
    try {
      await client.close();
    } catch {}
  }
  client = null;
}

module.exports = {
  open,
  close,
  getSecret,
  isSeeded,
  markSeeded,
  importLegacy,
  listQuizzes,
  getQuiz,
  countQuizzes,
  insertQuiz,
  updateQuiz,
  deleteQuiz,
  listHistory,
  insertHistory,
  deleteHistory,
};
