'use strict';
/*
 * Ma'lumotlar bazasi (SQLite). Node.js ichida o'rnatilgan `node:sqlite` ishlatiladi,
 * shuning uchun hech qanday qo'shimcha kutubxona kerak emas (Node 22.13+).
 * Fayl: <DATA_DIR>/test-uz.db
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

let db = null;

function open(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const { DatabaseSync } = require('node:sqlite');
  db = new DatabaseSync(path.join(dir, 'test-uz.db'));
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS quizzes (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      id TEXT NOT NULL UNIQUE,
      title TEXT NOT NULL,
      questions TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS history (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      id TEXT NOT NULL UNIQUE,
      date TEXT NOT NULL,
      data TEXT NOT NULL
    );
  `);
}

function getSetting(key) {
  const r = db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
  return r ? r.value : null;
}
function setSetting(key, value) {
  db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, String(value));
}
function getSecret() {
  let s = getSetting('secret');
  if (!s) { s = crypto.randomBytes(32).toString('hex'); setSetting('secret', s); }
  return s;
}
const isSeeded = () => getSetting('seeded') === '1';
const markSeeded = () => setSetting('seeded', '1');

const rowToQuiz = (r) => ({ id: r.id, title: r.title, questions: JSON.parse(r.questions), updatedAt: r.updated_at });

const listQuizzes = () => db.prepare('SELECT * FROM quizzes ORDER BY seq DESC').all().map(rowToQuiz);
function getQuiz(id) {
  const r = db.prepare('SELECT * FROM quizzes WHERE id = ?').get(String(id));
  return r ? rowToQuiz(r) : null;
}
const countQuizzes = () => db.prepare('SELECT COUNT(*) AS n FROM quizzes').get().n;
function insertQuiz(q) {
  db.prepare('INSERT INTO quizzes (id, title, questions, updated_at) VALUES (?, ?, ?, ?)')
    .run(q.id, q.title, JSON.stringify(q.questions), q.updatedAt || Date.now());
}
function updateQuiz(q) {
  db.prepare('UPDATE quizzes SET title = ?, questions = ?, updated_at = ? WHERE id = ?')
    .run(q.title, JSON.stringify(q.questions), q.updatedAt || Date.now(), q.id);
}
const deleteQuiz = (id) => db.prepare('DELETE FROM quizzes WHERE id = ?').run(String(id)).changes > 0;

const listHistory = () => db.prepare('SELECT data FROM history ORDER BY seq DESC').all().map((r) => JSON.parse(r.data));
function insertHistory(e, keep) {
  db.prepare('INSERT INTO history (id, date, data) VALUES (?, ?, ?)').run(e.id, e.date, JSON.stringify(e));
  db.prepare('DELETE FROM history WHERE seq NOT IN (SELECT seq FROM history ORDER BY seq DESC LIMIT ?)').run(keep || 200);
}
const deleteHistory = (id) => db.prepare('DELETE FROM history WHERE id = ?').run(String(id)).changes > 0;

/* Eski data.json faylidan bir martalik ko'chirish */
function importLegacy(obj) {
  db.exec('BEGIN');
  try {
    if (obj.secret && !getSetting('secret')) setSetting('secret', obj.secret);
    for (const q of [...(obj.quizzes || [])].reverse()) insertQuiz(q);
    for (const e of [...(obj.history || [])].reverse()) insertHistory(e, 200);
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

function close() { try { db.close(); } catch {} }

module.exports = {
  open, close, getSecret, isSeeded, markSeeded, importLegacy,
  listQuizzes, getQuiz, countQuizzes, insertQuiz, updateQuiz, deleteQuiz,
  listHistory, insertHistory, deleteHistory
};
