'use strict';
// Read Win11 notification store, emit new ones (WeChat only by default).
const { DatabaseSync } = require('node:sqlite');
const fs = require('fs');
const path = require('path');
const { iconOf, aumidIcon } = require('./notif-icons.cjs');

const BRIDGE = path.join(__dirname, '..', '.bridge');
const STATE = path.join(BRIDGE, 'notif-state.json');
const DB = path.join(process.env.LOCALAPPDATA || '', 'Microsoft/Windows/Notifications/wpndatabase.db');

const OUT = path.join(BRIDGE, 'notif.jsonl');
let writes = 0;
function emit(o) {
  try {
    fs.appendFileSync(OUT, JSON.stringify(o) + '\n');
    if (++writes % 200 === 0 && fs.statSync(OUT).size > 4 * 1024 * 1024) fs.writeFileSync(OUT, '');
  } catch (_) {}
}

let lastId = 0;
try { lastId = JSON.parse(fs.readFileSync(STATE, 'utf8')).lastId || 0; } catch (_) {}

let db = null;
let queryStmt = null;
function open() {
  try {
    db = new DatabaseSync(DB, { readOnly: true });
    queryStmt = db.prepare(
      `SELECT n.Id AS id, n.Payload AS payload, h.PrimaryId AS app
       FROM Notification n LEFT JOIN NotificationHandler h ON h.RecordId = n.HandlerId
       WHERE n.Id > ? ORDER BY n.Id ASC LIMIT 20`
    );
    return true;
  } catch (e) {
    emit({ t: 'log', msg: 'db open fail: ' + e.message });
    db = null;
    queryStmt = null;
    return false;
  }
}

function textOf(payload) {
  if (!payload) return [];
  const s = Buffer.from(payload).toString('utf8');
  const out = [];
  const re = /<(text|title)[^>]*>([\s\S]*?)<\/(?:text|title)>/g;
  let m;
  while ((m = re.exec(s)) !== null) {
    const v = m[2].replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&').replace(/&quot;/g, '"').trim();
    if (v) out.push(v);
  }
  return out;
}

let lastDbStamp = '';
function dbChanged() {
  try {
    const s1 = fs.statSync(DB).mtimeMs;
    let s2 = 0;
    try { s2 = fs.statSync(DB + '-wal').mtimeMs; } catch (_) {}
    const stamp = `${s1}|${s2}`;
    if (stamp === lastDbStamp) return false;
    lastDbStamp = stamp;
    return true;
  } catch (_) { return true; }
}

function poll() {
  // 重新打开数据库成功时补报一次 ready，主进程才能把之前的「通知数据库暂不可读」黄点清掉。
  if (!db) {
    if (!open()) return;
    emit({ t: 'ready', lastId });
  }
  if (!dbChanged()) return;
  try {
    const rows = queryStmt.all(lastId);
    for (const r of rows) {
      lastId = r.id;
      const app = String(r.app || '');
      const texts = textOf(r.payload);
      if (!texts.length) continue;
      emit({ t: 'notif', id: r.id, app, title: texts[0] || '', body: texts[1] || texts[0] || '', icon: iconOf(r.payload) || aumidIcon(app) });
    }
    if (rows.length) fs.writeFileSync(STATE, JSON.stringify({ lastId }));
  } catch (e) {
    emit({ t: 'log', msg: 'poll fail: ' + e.message });
    try { db.close(); } catch (_) {}
    db = null;
    queryStmt = null;
    lastDbStamp = '';
  }
}

// initialise cursor so old notifications are ignored
if (!lastId) {
  try {
    const d = new DatabaseSync(DB, { readOnly: true });
    const row = d.prepare('SELECT MAX(Id) AS m FROM Notification').get();
    lastId = Number(row.m || 0);
    fs.writeFileSync(STATE, JSON.stringify({ lastId }));
    d.close();
  } catch (e) { emit({ t: 'log', msg: 'init fail: ' + e.message }); }
}

emit({ t: 'ready', lastId });
setInterval(poll, 1000);
setInterval(() => emit({ t: 'heartbeat', ts: Date.now() }), 10000);
poll();
