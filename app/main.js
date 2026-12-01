'use strict';
const { app, BrowserWindow, screen, ipcMain, nativeImage, shell } = require('electron');
const path = require('path');
const fs = require('fs');
const { spawn } = require('child_process');

const ROOT = path.join(__dirname, '..');
const BRIDGE = path.join(ROOT, '.bridge');
const BOOTLOG = path.join(BRIDGE, 'boot.log');
function b(s) { try { fs.appendFileSync(BOOTLOG, new Date().toISOString() + ' ' + s + '\n'); } catch (_) {} }
b('main.js loaded');
process.on('uncaughtException', (e) => b('uncaught ' + (e && e.stack || e)));
process.on('unhandledRejection', (e) => b('unhandled ' + (e && e.stack || e)));
const WIN_W = 780;
const WIN_H = 560;

if (!fs.existsSync(BRIDGE)) fs.mkdirSync(BRIDGE, { recursive: true });
// keep all Chromium profile data inside the app folder (portable, avoids %APPDATA% ACL issues)
const USERDATA = path.join(ROOT, '.userdata');
if (!fs.existsSync(USERDATA)) fs.mkdirSync(USERDATA, { recursive: true });
try { app.setPath('userData', USERDATA); } catch (e) { b('setPath fail ' + e.message); }
b('userData=' + USERDATA);
try { fs.unlinkSync(path.join(BRIDGE, 'stop.flag')); } catch (e) {}

let win = null;
let seq = 0;
const children = [];

function log(...a) {
  try {
    fs.appendFileSync(path.join(BRIDGE, 'main.log'), `[${new Date().toISOString()}] ${a.join(' ')}\n`);
  } catch (_) {}
}

function send(channel, payload) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
}

function createWindow() {
  const d = screen.getPrimaryDisplay();
  const wa = d.workArea;
  win = new BrowserWindow({
    width: WIN_W,
    height: WIN_H,
    x: Math.round(wa.x + (wa.width - WIN_W) / 2),
    y: Math.round(wa.y),
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    hasShadow: false,
    alwaysOnTop: true,
    focusable: true,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
      spellcheck: false,
    },
  });

  win.setAlwaysOnTop(true, 'screen-saver');
  win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  // dev convenience: editing renderer files reloads the UI in place
  try {
    let t = null;
    fs.watch(path.join(__dirname, 'renderer'), { recursive: true }, () => {
      clearTimeout(t);
      t = setTimeout(() => { try { win.webContents.reloadIgnoringCache(); } catch (e) {} }, 260);
    });
  } catch (e) { log('watch fail ' + e.message); }
  win.once('ready-to-show', () => {
    win.showInactive();
    log('window shown', JSON.stringify(win.getBounds()));
  });
  // 渲染进程如果崩了，窗口会变成一整块黑；自动 reload 一次兜底
  win.webContents.on('render-process-gone', (_e, details) => {
    log('renderer gone', details && details.reason);
    setTimeout(() => { try { if (win && !win.isDestroyed()) win.reload(); } catch (e) {} }, 600);
  });  win.on('closed', () => { win = null; });
}

function writeCmd(obj) {
  try {
    fs.writeFileSync(path.join(BRIDGE, 'cmd.json'), JSON.stringify(Object.assign({ seq: Date.now() }, obj)));
  } catch (e) { log('writeCmd fail', e.message); }
}

/* ---------------- sidecars ---------------- */
/* media.ps1 / display.ps1 are started by 启动灵动岛.cmd as siblings of electron
   (children of electron cannot enumerate other processes), and talk back by
   appending JSON lines to files under .bridge/. */

function tailJsonl(file, onLine) {
  let offset = 0;
  let rest = '';
  setInterval(() => {
    let st;
    try { st = fs.statSync(file); } catch (e) { return; }
    if (st.size < offset) { offset = 0; rest = ''; }
    if (st.size === offset) return;
    try {
      const fd = fs.openSync(file, 'r');
      const len = st.size - offset;
      const buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, offset);
      fs.closeSync(fd);
      offset = st.size;
      const text = rest + buf.toString('utf8');
      const parts = text.split('\n');
      rest = parts.pop() || '';
      for (const p of parts) {
        const line = p.trim();
        if (!line) continue;
        try { onLine(JSON.parse(line)); } catch (e) { log('tail bad json', line.slice(0, 100)); }
      }
    } catch (e) { log('tail fail', e.message); }
  }, 60);
}

const PS = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';

let notifChild = null;

function startNotif() {
  const script = path.join(__dirname, '..', 'agent', 'notif.cjs');
  if (!fs.existsSync(script)) { log('notif sidecar missing'); return; }
  const TMPDIR = path.join(ROOT, '.tmp');
  try { fs.mkdirSync(TMPDIR, { recursive: true }); } catch (e) {}
  const child = spawn(process.execPath, [script], {
    cwd: ROOT,
    env: Object.assign({}, process.env, { TEMP: TMPDIR, TMP: TMPDIR, ELECTRON_RUN_AS_NODE: '1' }),
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  notifChild = child;
  let buf = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    buf += chunk;
    let idx;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      try {
        const msg = JSON.parse(line);
        if (msg.t === 'notif') send('notif', msg);
      } catch (e) { log('notif bad json'); }
    }
  });
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (d) => log('notif ERR', String(d).trim().slice(0, 200)));
  child.on('exit', (code) => {
    log('notif exited', code);
    if (!app.isQuiting) setTimeout(startNotif, 2000);
  });
}

let artMtime = 0;
function pollArt() {
  const f = path.join(BRIDGE, 'art.json');
  try {
    const st = fs.statSync(f);
    if (st.mtimeMs === artMtime) return;
    artMtime = st.mtimeMs;
    const j = JSON.parse(fs.readFileSync(f, 'utf8'));
    if (j && j.data && j.key) send('art', { key: j.key, title: j.title, data: j.data });
  } catch (e) {}
}

function startSidecars() {  tailJsonl(path.join(BRIDGE, 'media.jsonl'), (msg) => {
    if (msg.t === 'media') send('media', msg); else if (msg.t === 'dsh') send('dsh', msg);
    else if (msg.t === 'click') onGlobalClick(msg.x, msg.y);
    else if (msg.t === 'error') log('media error', msg.where, msg.msg);
  });
  tailJsonl(path.join(BRIDGE, 'display.jsonl'), (msg) => send('display', msg));
  // 微信消息：wechat.ps1（启动器拉起的兄弟进程）用 UI 自动化读微信会话列表，
  // 新消息写成 JSON 行；微信 4.x 不投递系统通知，所以不用 notif.cjs。
  tailJsonl(path.join(BRIDGE, 'wechat.jsonl'), (msg) => {
    if (msg && msg.t === 'wechat') send('wechat', msg);
    else if (msg && msg.t === 'error') log('wechat error', msg.msg);
  });
  setInterval(pollArt, 500);
}

function onGlobalClick(sx, sy) {
  if (!win || win.isDestroyed()) return;
  const b = win.getBounds();
  const scale = screen.getPrimaryDisplay().scaleFactor || 1;
  send('global-click', { x: Math.round(sx / scale - b.x), y: Math.round(sy / scale - b.y) });
}

/* ---------------- ipc ---------------- */
/* 窗口尺寸固定（WIN_W×WIN_H），渲染器只做窗口内的形变动画：
   不再随岛体大小调整窗口，杜绝窗口重设大小时的一两帧错位抖动，
   也给左右拖动留出不被裁切的余量。 */

/* 隐藏唤醒：渲染器报告原位矩形后，主进程轮询鼠标位置，
   在原位停留满 1 秒即通知渲染器水滴式出现。 */
/* 鼠标穿透：窗口是固定大尺寸的，只有岛/小圆所在的那块矩形吃鼠标，
   其余透明区域把点击让给下面的程序。用主进程轮询光标位置来判断，
   不依赖 Chromium 的 forward 转发（那个在透明窗口里经常收不到事件）。 */
let hitRect = null;
let hitHold = false;
let hitInside = null;
let hitHoldAt = 0;
let lastHoldLogged = false;
ipcMain.on('hit-rect', (_e, r) => {
  if (!r) return;
  hitRect = { x: r.x, y: r.y, w: r.w, h: r.h };
  hitHold = !!r.hold;
  if (hitHold) hitHoldAt = Date.now();
  if (hitHold !== lastHoldLogged) {
    lastHoldLogged = hitHold;
    log('hold=' + hitHold + ' rect=' + JSON.stringify({ x: hitRect.x, y: hitRect.y, w: hitRect.w, h: hitRect.h }));
  }
  if (!global.__hitLogged) { global.__hitLogged = 1; log('hit-rect ' + JSON.stringify(r)); }
});

function startHitWatch() {
  if (!win || win.isDestroyed()) return;
  win.setIgnoreMouseEvents(true, { forward: true });
  setInterval(() => {
    if (!win || win.isDestroyed() || !hitRect) return;
    // 拖拽期间渲染器每 250ms 重发 hold:true 续期；一旦停止续期（渲染器死了）
    // 2 秒后自动解除穿透锁，避免整块透明区域变成永久点击死区
    if (hitHold && Date.now() - hitHoldAt > 2000) hitHold = false;
    if (hitHold) {
      if (hitInside !== true) { hitInside = true; win.setIgnoreMouseEvents(false); }
      return;
    }
    const b = win.getBounds();
    const p = screen.getCursorScreenPoint(); // 已是 DIP，跟窗口 bounds 同一坐标系
    const cx = p.x - b.x;
    const cy = p.y - b.y;
    const M = 2;
    const inside = cx >= hitRect.x - M && cx <= hitRect.x + hitRect.w + M &&
                   cy >= hitRect.y - M && cy <= hitRect.y + hitRect.h + M;
    if (inside !== hitInside) {
      hitInside = inside;
      win.setIgnoreMouseEvents(!inside, { forward: true });
    }
  }, 8);
}

let reviveWatch = null;

ipcMain.on('hide', (_e, rect) => {
  if (!win || win.isDestroyed()) return;
  if (reviveWatch) { clearInterval(reviveWatch); reviveWatch = null; }
  if (!rect || typeof rect.w !== 'number' || rect.w <= 0) return;
  const M = 14;
  const b = win.getBounds();
  const zone = {
    x: b.x + rect.x - M,
    y: b.y + rect.y - M,
    x2: b.x + rect.x + rect.w + M,
    y2: b.y + rect.y + rect.h + M,
  };
  const rel = { x: rect.x - M, y: rect.y - M, w: rect.w + M * 2, h: rect.h + M * 2 };
  let dwell = 0;
  let last = 0;
  reviveWatch = setInterval(() => {
    try {
      const bb = win.getBounds();
      const zx = bb.x + rel.x, zy = bb.y + rel.y, zx2 = zx + rel.w, zy2 = zy + rel.h;
      const p = screen.getCursorScreenPoint();
      const inside = p.x >= zx && p.x <= zx2 && p.y >= zy && p.y <= zy2;
      const now = Date.now();
      if (last) dwell = inside ? dwell + (now - last) : 0;
      last = now;
      if (dwell >= 1000) {
        clearInterval(reviveWatch);
        reviveWatch = null;
        send('revive', {});
      }
    } catch (e) {
      if (reviveWatch) { clearInterval(reviveWatch); reviveWatch = null; }
    }
  }, 100);
});

ipcMain.on('media-cmd', (_e, obj) => writeCmd(obj));

ipcMain.on('display-cmd', (_e, obj) => {
  try {
    seq += 1;
    fs.writeFileSync(path.join(BRIDGE, 'display-cmd.json'), JSON.stringify(Object.assign({ seq }, obj)));
  } catch (e) { log('display cmd fail', e.message); }
});

ipcMain.on('wechat-cmd', (_e, obj) => {
  try {
    seq += 1;
    fs.writeFileSync(path.join(BRIDGE, 'wechat-cmd.json'), JSON.stringify(Object.assign({ seq }, obj)));
  } catch (e) { log('wechat cmd fail', e.message); }
});

ipcMain.on('quit', () => {
  app.isQuiting = true;
  try { fs.writeFileSync(path.join(BRIDGE, 'stop.flag'), '1'); } catch (e) {}
  if (notifChild) { try { notifChild.kill(); } catch (_) {} }
  app.quit();
});

ipcMain.on('recenter', () => {
  const d = screen.getPrimaryDisplay();
  const wa = d.workArea;
  win.setBounds({ x: Math.round(wa.x + (wa.width - WIN_W) / 2), y: Math.round(wa.y), width: WIN_W, height: WIN_H });
});

ipcMain.on('log', (_e, s) => log('renderer', s));

/* ---------------- lifecycle ---------------- */
b('commands switches'); app.commandLine.appendSwitch('disable-renderer-backgrounding');
app.commandLine.appendSwitch('disable-background-timer-throttling');

function isAlive(pid) { try { process.kill(pid, 0); return true; } catch (e) { return false; } }
const LOCK = path.join(BRIDGE, 'island.lock');
let gotLock = true;
let hasLock = false;
try {
  const pid = parseInt(fs.readFileSync(LOCK, 'utf8'), 10);
  if (pid && pid !== process.pid && isAlive(pid)) gotLock = false;
} catch (e) {}
if (gotLock) { hasLock = true; try { fs.writeFileSync(LOCK, String(process.pid)); } catch (e) {} }
b('gotLock=' + gotLock + ' pid=' + process.pid);
if (!gotLock) {
  app.quit();
} else {
  process.on('exit', () => { try { fs.unlinkSync(LOCK); } catch (e) {} });

  b('before whenReady'); app.whenReady().then(() => { b('whenReady fired');
    b('creating window'); createWindow(); b('window created');
    setTimeout(startSidecars, 250);
    startHitWatch();

    screen.on('display-metrics-changed', () => {
      if (!win) return;
      const d = screen.getPrimaryDisplay();
      const wa = d.workArea;
      win.setBounds({ x: Math.round(wa.x + (wa.width - WIN_W) / 2), y: Math.round(wa.y), width: WIN_W, height: WIN_H });
    });
  });

  // 只有持锁的实例才写 stop.flag：重复启动的第二个实例退出时不能把正在运行的岛关掉
  app.on('before-quit', () => {
    if (!hasLock) return;
    try { fs.writeFileSync(path.join(BRIDGE, 'stop.flag'), '1'); } catch (e) {}
  });

  app.on('window-all-closed', () => {
    if (hasLock) { try { fs.writeFileSync(path.join(BRIDGE, 'stop.flag'), '1'); } catch (e) {} }
    children.forEach((c) => { try { c.kill(); } catch (_) {} });
    app.quit();
  });
}
