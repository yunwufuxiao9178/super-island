'use strict';
const { app, BrowserWindow, screen, ipcMain, clipboard, powerMonitor } = require('electron');
const path = require('path');
const fs = require('fs');
const featureModule = require('./features.cjs');
const healthModule = require('./health.cjs');
const lyricsModule = require('./lyrics.cjs');
try { app.setName('SuperIslandV6'); } catch (_) {}
let features = null;
let lyrics = null;

const ROOT = path.join(__dirname, '..');
const BRIDGE = path.join(ROOT, '.bridge');
const BOOTLOG = path.join(BRIDGE, 'boot.log');
function appendLog(file, line) {
  try {
    const st = fs.statSync(file);
    if (st.size > 1048576) { try { fs.unlinkSync(file + '.1'); } catch (_) {} try { fs.renameSync(file, file + '.1'); } catch (_) {} }
  } catch (_) {}
  try { fs.appendFileSync(file, line); } catch (_) {}
}
function b(s) { appendLog(BOOTLOG, new Date().toISOString() + ' ' + s + '\n'); }
b('main.js loaded v7.0.0');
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
let seq = Date.now(); // 同 features.cjs：用时间戳起步，避免重启后新命令序号小于侧车残留的 lastSeq
const WINDOW_STATE = path.join(BRIDGE, 'window-state.json');
let anchorDisplayId = null;
try {
  const saved = JSON.parse(fs.readFileSync(WINDOW_STATE, 'utf8'));
  if (saved && Number.isFinite(saved.displayId)) anchorDisplayId = saved.displayId;
} catch (e) {}
let hitInside = null;
let lastArtPayload = null;
let lastMediaPayload = null;

function log(...a) {
  appendLog(path.join(BRIDGE, 'main.log'), `[${new Date().toISOString()}] ${a.join(' ')}\n`);
}

function send(channel, payload) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
}

/* 看门狗：区分侧车自己报的状态和心跳超时，待机恢复不会误报黄点。见 health.cjs */
const health = healthModule.createHealthRegistry({
  send: (channel, payload) => send(channel, payload),
  log: (...a) => log(...a),
});
function sendHealth(module, status, message) { health.report(module, status, message); }
function noteSidecar(module) { health.noteAlive(module); }

function boundsForDisplay(d) {
  const wa = d.workArea;
  return {
    x: Math.round(Math.max(wa.x, Math.min(wa.x + (wa.width - WIN_W) / 2, wa.x + wa.width - WIN_W))),
    y: Math.round(wa.y),
    width: WIN_W,
    height: WIN_H,
  };
}

function sameBounds(a, b) {
  return a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
}

function placeWindowOnDisplay(d) {
  if (!win || win.isDestroyed() || !d) return;
  if (anchorDisplayId !== d.id) {
    anchorDisplayId = d.id;
    try { fs.writeFileSync(WINDOW_STATE, JSON.stringify({ displayId: d.id })); } catch (e) { log('window state save fail', e.message); }
  }
  const next = boundsForDisplay(d);
  if (!sameBounds(win.getBounds(), next)) {
    win.setBounds(next);
    hitInside = null;
    win.setIgnoreMouseEvents(true, { forward: true });
    log('window moved to display', d.id, 'scale', d.scaleFactor, JSON.stringify(next));
  }
}

function ensureWindowPlacement(useCursor) {
  if (!win || win.isDestroyed()) return;
  const displays = screen.getAllDisplays();
  let d = useCursor ? null : displays.find((item) => item.id === anchorDisplayId);
  if (!d) d = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
  if (!d) d = screen.getPrimaryDisplay();
  placeWindowOnDisplay(d);
}

function createWindow() {
  const d = screen.getAllDisplays().find((item) => item.id === anchorDisplayId) || screen.getPrimaryDisplay();
  const initial = boundsForDisplay(d);
  anchorDisplayId = d.id;
  win = new BrowserWindow({
    width: initial.width,
    height: initial.height,
    x: initial.x,
    y: initial.y,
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
      backgroundThrottling: true,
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
  win.webContents.on('did-finish-load', () => {
    // 页面热重载后立即恢复封面、媒体、歌词和模块状态，不再等侧车下一次上报。
    if (lastMediaPayload) send('media', lastMediaPayload);
    if (lastArtPayload) send('art', lastArtPayload);
    if (lyrics) lyrics.resend();
    health.resend();
    try { if (features) send('v6-state', features.publicState()); } catch (e) { log('resend state fail ' + e.message); }
  });
  // 渲染进程如果崩了，窗口会变成一整块黑；自动 reload 一次兜底
  win.webContents.on('render-process-gone', (_e, details) => {
    log('renderer gone', details && details.reason);
    setTimeout(() => { try { if (win && !win.isDestroyed()) win.reload(); } catch (e) {} }, 600);
  });
  win.on('closed', () => { win = null; });
}

function writeCmd(obj) {
  try {
    seq += 1;
    fs.writeFileSync(path.join(BRIDGE, 'cmd.json'), JSON.stringify(Object.assign({ seq }, obj)));
  } catch (e) { log('writeCmd fail', e.message); }
}

/* ---------------- sidecars ---------------- */
/* media.ps1 / display.ps1 are started by 启动灵动岛.cmd as siblings of electron
   (children of electron cannot enumerate other processes), and talk back by
   appending JSON lines to files under .bridge/.
   V5.1 uses one directory watcher plus a 1-second fallback instead of three
   60 ms stat loops. Truncation/rotation remains safe because offsets are reset. */
const jsonlTails = new Map();

function readJsonlTail(tail) {
  if (tail.reading) return;
  tail.reading = true;
  try {
    let st;
    try { st = fs.statSync(tail.file); } catch (e) { return; }
    if (st.size < tail.offset) { tail.offset = 0; tail.rest = ''; }
    if (st.size === tail.offset) return;
    const fd = fs.openSync(tail.file, 'r');
    try {
      const len = st.size - tail.offset;
      const buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, tail.offset);
      tail.offset = st.size;
      const text = tail.rest + buf.toString('utf8');
      const parts = text.split('\n');
      tail.rest = parts.pop() || '';
      for (const p of parts) {
        const line = p.trim();
        if (!line) continue;
        try { tail.onLine(JSON.parse(line)); } catch (e) { log('tail bad json', path.basename(tail.file), line.slice(0, 100)); }
      }
    } finally { fs.closeSync(fd); }
  } catch (e) {
    log('tail fail', path.basename(tail.file), e.message);
  } finally {
    tail.reading = false;
  }
}

function scheduleJsonlTail(tail) {
  if (tail.timer) return;
  tail.timer = setTimeout(() => { tail.timer = null; readJsonlTail(tail); }, 12);
}

function tailJsonl(file, onLine) {
  const tail = { file, onLine, offset: 0, rest: '', timer: null, reading: false };
  jsonlTails.set(path.basename(file), tail);
  scheduleJsonlTail(tail);
}

let artMtime = 0;
function pollArt() {
  const f = path.join(BRIDGE, 'art.json');
  try {
    const st = fs.statSync(f);
    if (st.mtimeMs === artMtime) return;
    artMtime = st.mtimeMs;
    const j = JSON.parse(fs.readFileSync(f, 'utf8'));
    if (j && j.data && j.key) {
      lastArtPayload = { key: j.key, title: j.title, artist: j.artist, album: j.album, data: j.data };
      send('art', lastArtPayload);
    }
  } catch (e) {}
}

let gameStateMtime = 0;
function pollGameHealth() {
  const f = path.join(BRIDGE, 'game-state.json');
  try {
    const st = fs.statSync(f);
    if (st.mtimeMs === gameStateMtime) return;
    gameStateMtime = st.mtimeMs;
    const j = JSON.parse(fs.readFileSync(f, 'utf8'));
    noteSidecar('game');
    if (j && j.running != null) send('game', j);
    if (j.error) sendHealth('game', 'warn', String(j.error));
    else sendHealth('game', 'ok', j.trigger ? `最近触发：${j.trigger}` : `游戏守卫正常 · ${Number(j.roots) || 0} 个游戏库`);
  } catch (e) {}
}

function startBridgeWatch() {
  try {
    fs.watch(BRIDGE, (_event, filename) => {
      const name = filename && filename.toString();
      if (!name) return;
      const tail = jsonlTails.get(name);
      if (tail) scheduleJsonlTail(tail);
      else if (name === 'art.json') pollArt();
      else if (name === 'game-state.json') pollGameHealth();
    });
  } catch (e) { log('bridge watch fail', e.message); }
  // 文件在轮替或被杀毒软件拦截时，低频兜底仍能让事件流恢复。
  setInterval(() => {
    jsonlTails.forEach(scheduleJsonlTail);
    pollArt();
    pollGameHealth();
  }, 2000);
  setInterval(() => {
    for (const module of health.tick()) {
      if (features) features.recover(module);
    }
  }, 5000);
}

function startSidecars() {
  tailJsonl(path.join(BRIDGE, 'media.jsonl'), (msg) => {
    noteSidecar('media');
    if (msg.t === 'media') {
      lastMediaPayload = msg;
      send('media', msg);
      sendHealth('media', 'ok', '媒体后台正常');
      if (lyrics) {
        if (msg.title) lyrics.lookup({ title: msg.title, artist: msg.artist || '', album: msg.album || '', dur: msg.dur || 0 });
        else lyrics.lookup({ title: '' });
      }
    }
    else if (msg.t === 'dsh') send('dsh', msg);
    else if (msg.t === 'click') onGlobalClick(msg.x, msg.y);
    else if (msg.t === 'ready') sendHealth('media', 'ok', '媒体后台正常');
    else if (msg.t === 'error') {
      log('media error', msg.where, msg.msg);
      sendHealth('media', 'warn', `媒体模块：${msg.msg || msg.where || '读取失败'}`);
    }
  });
  tailJsonl(path.join(BRIDGE, 'display.jsonl'), (msg) => {
    noteSidecar('display');
    if (msg.t === 'error') {
      log('display error', msg.error || '');
      sendHealth('display', 'warn', msg.error || '显示模块读取失败');
    } else {
      if (['ready', 'change', 'list', 'setMode', 'ping'].includes(msg.t)) sendHealth('display', 'ok', '显示模块正常');
      send('display', msg);
    }
  });
  // 微信消息：wechat.ps1（启动器拉起的兄弟进程）用 UI 自动化读微信会话列表，
  // 新消息写成 JSON 行；微信 4.x 不投递系统通知，所以不用 notif.cjs。
  tailJsonl(path.join(BRIDGE, 'wechat.jsonl'), (msg) => {
    noteSidecar('wechat');
    if (msg && msg.t === 'wechat') {
      if (features) features.notify({ type: 'wechat', app: '微信', title: msg.chat || msg.title || '微信', body: msg.body || msg.title || '', chat: msg.chat || '', appPath: msg.appPath || '', action: { kind: 'wechat', chat: msg.chat || '' } });
    }
    else if (msg && msg.t === 'health') sendHealth(msg.module || 'wechat', msg.status, msg.message);
    else if (msg && msg.t === 'ready') sendHealth('wechat', 'starting', '正在检测微信窗口');
    else if (msg && msg.t === 'error') {
      log('wechat error', msg.msg);
      sendHealth('wechat', 'warn', msg.msg || '微信读取失败');
    }
  });
  tailJsonl(path.join(BRIDGE, 'system.jsonl'), (msg) => {
    noteSidecar('system');
    if (features) features.handleSystem(msg);
  });
  tailJsonl(path.join(BRIDGE, 'notif.jsonl'), (msg) => {
    noteSidecar('notifications');
    if (features) features.handleNotif(msg);
  });
  startBridgeWatch();
  pollArt();
  pollGameHealth();
}

function onGlobalClick(sx, sy) {
  if (!win || win.isDestroyed()) return;
  const b = win.getBounds();
  let p = { x: Number(sx), y: Number(sy) };
  // GetCursorPos/System.Windows.Forms 返回物理像素；混合 DPI 下必须先转 DIP，
  // 不能再固定除以主屏 scaleFactor。
  try {
    if (typeof screen.screenToDipPoint === 'function') p = screen.screenToDipPoint(p);
    else {
      const d = screen.getAllDisplays().find((item) => {
        const s = item.scaleFactor || 1;
        const r = item.bounds;
        return p.x >= r.x * s && p.x < (r.x + r.width) * s && p.y >= r.y * s && p.y < (r.y + r.height) * s;
      }) || screen.getPrimaryDisplay();
      const scale = d.scaleFactor || 1;
      p = { x: p.x / scale, y: p.y / scale };
    }
  } catch (e) { log('dip conversion fail', e.message); }
  send('global-click', { x: Math.round(p.x - b.x), y: Math.round(p.y - b.y) });
}

/* ---------------- ipc ---------------- */
/* 窗口尺寸固定（WIN_W×WIN_H），渲染器只做窗口内的形变动画：
   不再随岛体大小调整窗口，杜绝窗口重设大小时的一两帧错位抖动，
   也给左右拖动留出不被裁切的余量。 */

/* 隐藏唤醒：渲染器报告原位矩形后，主进程轮询鼠标位置，
   在原位停留满 1 秒即通知渲染器水滴式出现。 */
/* 鼠标穿透：窗口是固定大尺寸的，只有岛/小圆所在的那块矩形吃鼠标，
   其余透明区域把点击让给下面的程序。V5.1 按交互状态自适应 32/50/200ms，
   不再常驻 8ms（125Hz）轮询。 */
let hitRect = null;
let hitHold = false;
let hitHoldAt = 0;
let lastHoldLogged = false;
ipcMain.on('hit-rect', (_e, r) => {
  if (!r) return;
  hitRect = { x: Number(r.x) || 0, y: Number(r.y) || 0, w: Math.max(0, Number(r.w) || 0), h: Math.max(0, Number(r.h) || 0) };
  hitHold = !!r.hold;
  if (hitHold) hitHoldAt = Date.now();
  if (hitHold !== lastHoldLogged) {
    lastHoldLogged = hitHold;
    log('hold=' + hitHold + ' rect=' + JSON.stringify({ x: hitRect.x, y: hitRect.y, w: hitRect.w, h: hitRect.h }));
  }
  if (!global.__hitLogged) { global.__hitLogged = 1; log('hit-rect ' + JSON.stringify(r)); }
});

ipcMain.on('cursor-move', (_e, p) => {
  if (!win || win.isDestroyed() || !hitRect || hitHold || !hitRect.w || !hitRect.h || !p) return;
  const M = 2;
  const inside = p.x >= hitRect.x - M && p.x <= hitRect.x + hitRect.w + M && p.y >= hitRect.y - M && p.y <= hitRect.y + hitRect.h + M;
  if (inside !== hitInside) {
    hitInside = inside;
    win.setIgnoreMouseEvents(!inside, { forward: true });
  }
});

function startHitWatch() {
  if (!win || win.isDestroyed()) return;
  win.setIgnoreMouseEvents(true, { forward: true });
  function tick() {
    let delay = 50;
    try {
      if (!win || win.isDestroyed()) return;
      if (!hitRect) { delay = 250; }
      else if (hitRect.w === 0 || hitRect.h === 0) {
        // 岛已隐藏，唤醒由 reviveWatch 负责；这里只需等待下一次状态上报。
        if (hitInside !== false) { hitInside = false; win.setIgnoreMouseEvents(true, { forward: true }); }
        delay = 200;
      } else {
        // 拖拽期间渲染器每 250ms 重发 hold:true 续期；一旦停止续期（渲染器死了）
        // 2 秒后自动解除穿透锁，避免整块透明区域变成永久点击死区。
        if (hitHold && Date.now() - hitHoldAt > 2000) hitHold = false;
        if (hitHold) {
          if (hitInside !== true) { hitInside = true; win.setIgnoreMouseEvents(false); }
          delay = 50;
        } else {
          const b = win.getBounds();
          const p = screen.getCursorScreenPoint(); // DIP，与窗口 bounds 同一坐标系
          const cx = p.x - b.x;
          const cy = p.y - b.y;
          const M = 2;
          const inside = cx >= hitRect.x - M && cx <= hitRect.x + hitRect.w + M &&
                         cy >= hitRect.y - M && cy <= hitRect.y + hitRect.h + M;
          if (inside !== hitInside) {
            hitInside = inside;
            win.setIgnoreMouseEvents(!inside, { forward: true });
          }
          delay = inside ? 60 : 250; // cursor-move 事件优先，轮询仅作低频兜底
        }
      }
    } catch (e) { delay = 100; }
    setTimeout(tick, delay);
  }
  tick();
}

let reviveWatch = null;
ipcMain.on('hide', (_e, rect) => {
  if (!win || win.isDestroyed()) return;
  if (reviveWatch) { clearInterval(reviveWatch); reviveWatch = null; }
  if (!rect || typeof rect.w !== 'number' || rect.w <= 0) return;
  const M = 14;
  const b = win.getBounds();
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
  app.quit();
});

ipcMain.on('recenter', () => ensureWindowPlacement(true));
ipcMain.on('log', (_e, s) => log('renderer', s));

/* ---------------- lifecycle ---------------- */
b('commands switches');
// V5.1 静止时停止 rAF，保留 Chromium 默认的后台节流，不再强制关闭。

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

  b('before whenReady');
  app.whenReady().then(() => {
    b('whenReady fired');
    b('creating window');
    createWindow();
    lyrics = lyricsModule.createLyricsService({ BRIDGE, send, log });
    features = featureModule.init({ app, ROOT, BRIDGE, send, log, health: sendHealth, clearLyrics: () => lyrics.clearCache() });
    health.start();
    try {
      powerMonitor.on('suspend', () => log('system suspend'));
      powerMonitor.on('resume', () => { log('system resumed'); health.resume(); });
    } catch (e) { log('powerMonitor hook fail ' + e.message); }
    b('window and V6 features created');
    setTimeout(startSidecars, 250);
    startHitWatch();

    screen.on('display-metrics-changed', () => ensureWindowPlacement(false));
    screen.on('display-added', () => ensureWindowPlacement(false));
    screen.on('display-removed', () => ensureWindowPlacement(true));

    // 可选的本地冒烟测试：不启动 sidecar，只验证真实主进程和渲染层后自行退出。
    const smokeMs = Math.max(0, Math.min(30000, Number(process.env.SUPER_ISLAND_SMOKE_MS) || 0));
    if (smokeMs) {
      setTimeout(async () => {
        try {
          if (win && !win.isDestroyed()) {
            if (process.env.SUPER_ISLAND_SMOKE_MENU === '1') {
              await win.webContents.executeJavaScript("document.getElementById('island').click()");
              await new Promise((resolve) => setTimeout(resolve, 1600));
            }
            if (process.env.SUPER_ISLAND_SMOKE_V6 === '1') {
              const tools = ['system', 'monitor', 'timer', 'clipboard', 'launcher', 'weather', 'notifications', 'game', 'screenshot', 'todo', 'settings', 'clockStyle'];
              for (const tool of tools) {
                await win.webContents.executeJavaScript(`openTool(${JSON.stringify(tool)})`);
                await new Promise((resolve) => setTimeout(resolve, 650));
                const shot = await win.webContents.capturePage();
                fs.writeFileSync(path.join(BRIDGE, `smoke-${tool}.png`), shot.toPNG());
                const info = await win.webContents.executeJavaScript("({view:currentView(),title:document.getElementById('toolTitle').textContent,items:document.getElementById('toolBody').querySelectorAll('.list-item,.metric').length,overflow:document.getElementById('toolBody').scrollWidth>document.getElementById('toolBody').clientWidth})");
                log('v6 tool smoke', tool, JSON.stringify(info));
              }
              await win.webContents.executeJavaScript('backToMenu()');
            }
            if (process.env.SUPER_ISLAND_SMOKE_CLOCK === '1') {
              const originalStyle = await win.webContents.executeJavaScript("setting('appearance.clockStyle','digital')");
              await win.webContents.executeJavaScript("setView('menuFull');document.querySelector('[data-act=clockStyle]').click()");
              await new Promise((resolve) => setTimeout(resolve, 1000));
              fs.writeFileSync(path.join(BRIDGE, 'smoke-clock-style.png'), (await win.webContents.capturePage()).toPNG());
              await win.webContents.executeJavaScript("document.querySelector('[data-v6=clock-style][data-value=analog]').click()");
              await new Promise((resolve) => setTimeout(resolve, 800));
              const clockResult = await win.webContents.executeJavaScript("({style:setting('appearance.clockStyle','digital'),analog:islandEl.classList.contains('clock-analog'),width:GEO.clock.w,selected:document.querySelector('[data-value=analog]').classList.contains('sel')})");
              log('clock style smoke', JSON.stringify(clockResult));
              if (clockResult.style !== 'analog' || !clockResult.analog || clockResult.width !== 56 || !clockResult.selected) throw new Error('Clock style smoke failed');
              await win.webContents.executeJavaScript('closeCard()');
              await new Promise((resolve) => setTimeout(resolve, 1200));
              fs.writeFileSync(path.join(BRIDGE, 'smoke-clock-analog.png'), (await win.webContents.capturePage()).toPNG());
              await win.webContents.executeJavaScript(`patchSetting('appearance.clockStyle',${JSON.stringify(originalStyle)})`);
              await new Promise((resolve) => setTimeout(resolve, 1200));
            }
            if (process.env.SUPER_ISLAND_SMOKE_ACTIONS === '1') {
              await win.webContents.executeJavaScript("api.toolCmd({c:'timer',a:'cancel'});api.toolCmd({c:'stopwatch',a:'reset'});api.toolCmd({c:'notice-clear'});api.toolCmd({c:'timer',a:'start',ms:1200});api.toolCmd({c:'stopwatch',a:'start'});api.toolCmd({c:'todo',a:'add',text:'__V6_TEST_TODO__'});api.toolCmd({c:'apps',a:'add',name:'__V6_TEST_APP__',value:'https://example.com'});api.toolCmd({c:'game',a:'addName',value:'__V6_TEST_GAME__'})");
              clipboard.writeText('__V6_TEST_CLIPBOARD__');
              features.notify({ type: 'system', app: '__V6_TEST__', body: 'action test' });
              await new Promise((resolve) => setTimeout(resolve, 2200));
              await win.webContents.executeJavaScript("api.toolCmd({c:'stopwatch',a:'lap'});api.toolCmd({c:'stopwatch',a:'pause'})");
              const actionResult = await win.webContents.executeJavaScript("(async()=>{const launch=await api.toolInvoke({c:'launcher-search',q:'__V6_TEST_APP__'});return {timerFinished:!v6.timers.timer.running&&v6.timers.timer.remaining===0,timerNotice:v6.notices.some(x=>x.type==='timer'),stopwatch:v6.timers.stopwatch.elapsed>=1000&&v6.timers.stopwatch.laps.length===1,todo:v6.todos.some(x=>x.text==='__V6_TEST_TODO__'),clipboard:v6.clipboard.some(x=>x.text==='__V6_TEST_CLIPBOARD__'),launcher:launch.ok&&launch.items.length===1,notice:v6.notices.some(x=>x.app==='__V6_TEST__'),game:v6.settings.game.names.includes('__V6_TEST_GAME__'),weather:!!(v6.weather&&v6.weather.current)}})()");
              log('v6 action smoke', JSON.stringify(actionResult));
              if (Object.values(actionResult).some(v => !v)) throw new Error('V6 action smoke failed');
              await win.webContents.executeJavaScript("api.toolCmd({c:'timer',a:'cancel'});api.toolCmd({c:'stopwatch',a:'reset'});api.toolCmd({c:'clipboard',a:'clear'});api.toolCmd({c:'notice-clear'});const t=v6.todos.find(x=>x.text==='__V6_TEST_TODO__');if(t)api.toolCmd({c:'todo',a:'delete',id:t.id});api.toolCmd({c:'apps',a:'delete',index:0});api.toolCmd({c:'game',a:'removeName',value:'__V6_TEST_GAME__'})");
            }
            const image = await win.webContents.capturePage();
            const smokeState = await win.webContents.executeJavaScript("({view: state.view, rafPending: rafId !== 0, springs: {w: S.w.x, wv: S.w.v, h: S.h.x, hv: S.h.v, stage: S.stage.x, stageV: S.stage.v}, drag: {active: state.drag.active, x: state.drag.springX, vx: state.drag.vx}, health: state.health})");
            log('smoke state', JSON.stringify(smokeState));
            fs.writeFileSync(path.join(BRIDGE, 'smoke.png'), image.toPNG());
            log('smoke capture ok');
          }
        } catch (e) { log('smoke capture fail', e.message); }
        app.isQuiting = true;
        app.quit();
      }, smokeMs);
    }
  });

  // 只有持锁的实例才写 stop.flag：重复启动的第二个实例退出时不能把正在运行的岛关掉
  app.on('before-quit', () => {
    if (!hasLock) return;
    try { fs.writeFileSync(path.join(BRIDGE, 'stop.flag'), '1'); } catch (e) {}
  });

  app.on('window-all-closed', () => {
    if (hasLock) { try { fs.writeFileSync(path.join(BRIDGE, 'stop.flag'), '1'); } catch (e) {} }
    app.quit();
  });
}
