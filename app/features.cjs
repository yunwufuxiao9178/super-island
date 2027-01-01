'use strict';
/* Super Island V6 integrated features. Original code: Super Island contributors, MIT. */
const { app, ipcMain, clipboard, shell, dialog, desktopCapturer, screen } = require('electron');
const fs = require('fs');
const path = require('path');
const https = require('https');
const { spawn } = require('child_process');

let C = null;
let settings;
let clipboardItems = [];
let todos = [];
let notices = [];
let lastClip = '';
let clipWindow = '';
let clipBusy = false;
let weatherCache = null;
let weatherBusy = false;
const iconCache = new Map();
let lowBatteryNotified = false;
let seq = Date.now(); // 时间戳起步：重启后被侧车残留的 lastSeq 卡住时，小序号命令会被直接丢掉
const recoveryAt = new Map();

const DEFAULTS = {
  version: 6,
  startup: false,
  modules: { system: true, clipboard: true, notifications: true, weather: true, monitor: true },
  appearance: { animationScale: 1, defaultView: 'clock', clockStyle: 'digital', autoCollapseSeconds: 0 },
  notifications: { duration: 5200, historyLimit: 100, allow: [], block: [], dndStart: '', dndEnd: '', wechatAllow: [], wechatKeywords: [], mergeWindow: 2500 },
  clipboard: { limit: 30, exclude: ['keepass', '1password', 'bitwarden'] },
  music: { preferredPlayer: '', autoCollapseSeconds: 0, showLyrics: true },
  weather: { city: '宁波', latitude: null, longitude: null, refreshMinutes: 30 },
  privacy: { logContent: false },
  game: { mode: 'quit', fullscreenHide: false, restartDelay: 4, roots: [], names: [] },
};

function clone(o) { return JSON.parse(JSON.stringify(o)); }
function merge(a, b) {
  const out = clone(a);
  if (!b || typeof b !== 'object') return out;
  for (const [k, v] of Object.entries(b)) {
    if (v && typeof v === 'object' && !Array.isArray(v) && out[k] && typeof out[k] === 'object' && !Array.isArray(out[k])) out[k] = merge(out[k], v);
    else out[k] = v;
  }
  return out;
}
function file(name) { return path.join(C.BRIDGE, name); }
function readJson(name, fallback) { try { return JSON.parse(fs.readFileSync(file(name), 'utf8')); } catch (_) { return fallback; } }
function writeJson(name, value) {
  const target = file(name); const tmp = target + '.tmp';
  try { fs.writeFileSync(tmp, JSON.stringify(value, null, 2)); fs.renameSync(tmp, target); } catch (e) { C.log('write ' + name + ' fail ' + e.message); try { fs.unlinkSync(tmp); } catch (_) {} }
}
function boundedText(v, n = 1000) { return String(v == null ? '' : v).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '').slice(0, n); }
function send(channel, payload) { C.send(channel, payload); }
function saveSettings() { writeJson('settings.json', settings); syncGameConfig(); send('settings', settings); }
function syncGameConfig() {
  writeJson('games.json', { roots: settings.game.roots || [], names: settings.game.names || [], mode: settings.game.mode, fullscreenHide: !!settings.game.fullscreenHide, restartDelay: settings.game.restartDelay });
}
/* 自动扫描本机游戏：后台跑一次 agent\game-scan.ps1，结果进 .bridge\games-auto.json */
function scanGames() {
  try {
    const script = path.join(C.ROOT, 'agent', 'game-scan.ps1');
    if (!fs.existsSync(script)) throw new Error('缺少 game-scan.ps1');
    const p = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-File', script], { windowsHide: true, detached: true, stdio: 'ignore' });
    p.unref();
    C.log('game scan started');
  } catch (e) { C.log('game scan fail ' + e.message); }
}
function gameScanStatus() {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(C.BRIDGE, 'games-auto.json'), 'utf8'));
    return { ok: true, roots: (j.roots || []).length, names: (j.names || []).length, at: j.at || 0, stats: j.stats || {} };
  } catch (_) { return { ok: false }; }
}

function saveClipboard() { writeJson('clipboard.json', clipboardItems.slice(0, Number(settings.clipboard.limit) || 30)); }
function saveTodos() { writeJson('todos.json', todos.slice(0, 200)); }
function saveNotices() { writeJson('notifications.json', notices.slice(0, Number(settings.notifications.historyLimit) || 100)); }
function publicState() {
  return { settings, clipboard: clipboardItems, todos, notifications: notices, weather: weatherCache, timers: timerPublic() };
}
function sendState() { send('v6-state', publicState()); }

let timer = { endAt: 0, remaining: 0, running: false, duration: 0 };
let stopwatch = { startAt: 0, elapsed: 0, running: false, laps: [] };
function timerPublic() {
  return {
    timer: { running: timer.running, remaining: timer.running ? Math.max(0, timer.endAt - Date.now()) : timer.remaining, duration: timer.duration },
    stopwatch: { running: stopwatch.running, elapsed: stopwatch.elapsed + (stopwatch.running ? Date.now() - stopwatch.startAt : 0), laps: stopwatch.laps.slice(0, 50) },
  };
}
function saveTimers() { writeJson('timers.json', { timer, stopwatch }); }
function loadTimers() {
  const t = readJson('timers.json', null);
  if (!t) return;
  if (t.timer) timer = merge(timer, t.timer);
  if (t.stopwatch) stopwatch = merge(stopwatch, t.stopwatch);
  if (timer.running && timer.endAt <= Date.now()) { timer.running = false; timer.remaining = 0; }
}
function inDnd(date = new Date()) {
  const a = settings.notifications.dndStart, b = settings.notifications.dndEnd;
  if (!/^\d\d:\d\d$/.test(a || '') || !/^\d\d:\d\d$/.test(b || '')) return false;
  const mins = date.getHours() * 60 + date.getMinutes();
  const toMin = s => Number(s.slice(0, 2)) * 60 + Number(s.slice(3, 5));
  const x = toMin(a), y = toMin(b);
  return x <= y ? mins >= x && mins < y : mins >= x || mins < y;
}
function matchRule(value, rules) {
  const v = String(value || '').toLowerCase();
  return (rules || []).some(r => r && v.includes(String(r).toLowerCase()));
}
function appIcon(filePath) {
  if (iconCache.has(filePath)) return iconCache.get(filePath);
  const promise = app.getFileIcon(filePath, { size: 'normal' }).then(icon => icon.isEmpty() ? '' : icon.toDataURL()).catch(() => '');
  iconCache.set(filePath, promise);
  return promise;
}
function notify(n) {
  if (n.appPath && !n.icon) {
    appIcon(n.appPath).then(icon => notify(Object.assign({}, n, { appPath: '', icon })));
    return;
  }
  const item = {
    id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
    type: boundedText(n.type || 'system', 30), app: boundedText(n.app || n.title || '系统', 160),
    title: boundedText(n.title || '', 200), body: boundedText(n.body || '', 1000), chat: boundedText(n.chat || '', 200),
    icon: boundedText(n.icon || '', 2000000), ts: Date.now(), action: n.action || null,
  };
  if (item.type !== 'system' && item.type !== 'timer' && item.type !== 'todo' && item.type !== 'weather') {
    if (inDnd()) return;
    if (matchRule(item.app, settings.notifications.block)) return;
    if ((settings.notifications.allow || []).length && !matchRule(item.app, settings.notifications.allow)) return;
  }
  if (item.type === 'wechat') {
    const rules = settings.notifications.wechatAllow || [];
    if (rules.length && !matchRule(item.chat || item.title, rules)) return;
    if ((settings.notifications.wechatKeywords || []).length && matchRule(item.body, settings.notifications.wechatKeywords)) item.important = true;
  }
  notices.unshift(item);
  notices = notices.slice(0, Math.max(10, Math.min(300, Number(settings.notifications.historyLimit) || 100)));
  saveNotices();
  send('v6-notif', item);
  send('v6-history', notices);
}
function systemCommand(obj) {
  try { fs.writeFileSync(file('system-cmd.json'), JSON.stringify(Object.assign({ seq: ++seq }, obj))); } catch (e) { C.log('system cmd ' + e.message); }
}
function handleSystem(m) {
  if (!m) return;
  if (m.foreground) clipWindow = String(m.foreground).toLowerCase();
  if (m.t === 'system') {
    if (!m.lite) send('system', m);
    const b = m.battery;
    if (b && b.present && !b.charging && Number(b.percent) <= 20 && !lowBatteryNotified) {
      lowBatteryNotified = true;
      notify({ type: 'system', app: '电源', title: '电量偏低', body: `剩余 ${b.percent}%，建议连接电源。` });
    }
    if (b && (b.charging || Number(b.percent) > 25)) lowBatteryNotified = false;
  } else if (m.t === 'action') send('system-action', m);
  else if (m.t === 'error') C.health('system', 'warn', boundedText(m.msg || '系统模块读取失败', 300));
  else if (m.t === 'ready') C.health('system', 'ok', '系统模块正常');
}
function handleNotif(m) {
  if (!m) return;
  if (m.t === 'notif' && settings.modules.notifications) notify({ type: 'app', app: m.app, title: m.title, body: m.body, icon: m.icon });
  else if (m.t === 'ready') C.health('notifications', 'ok', 'Windows 通知只读监听正常');
  else if (m.t === 'log') C.health('notifications', 'warn', '通知数据库暂不可读，将在后台重试');
}
function recover(module) {
  const now = Date.now(), last = recoveryAt.get(module) || 0;
  if (now - last < 60000) return;
  recoveryAt.set(module, now);
  try {
    const script = path.join(C.ROOT, 'repair.vbs');
    C.log('recovery requested', module, script);
    shell.openPath(script).then(err => { if (err) C.log('recovery shell fail', module, err); }).catch(e => C.log('recovery shell fail', module, e.message));
  } catch (e) { C.log('recover fail ' + e.message); }
}

/* V6 精简：快速启动器已移除（需求：菜单只留日常会用到的项），相关入口和设置一并删掉。 */

function requestJson(url) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, { headers: { 'User-Agent': 'SuperIsland/7.0 (Open-Meteo client)' }, timeout: 12000 }, res => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', d => { if (body.length < 3000000) body += d; });
      res.on('end', () => {
        if (res.statusCode < 200 || res.statusCode >= 300) return reject(new Error('HTTP ' + res.statusCode));
        try { resolve(JSON.parse(body)); } catch (e) { reject(e); }
      });
    });
    req.on('timeout', () => req.destroy(new Error('天气请求超时')));
    req.on('error', reject);
  });
}
/* 天气只在「真的在下 / 两小时内大概率要下」时提醒一次。
   时间戳写到 .bridge\weather-alert.json，重启不会重复提醒；两小时内不再打扰。 */
let lastRainAlert = 0;   // 真正的值在 init() 里从文件读，模块加载时 C 还没初始化
const RAIN_COOLDOWN = 2 * 3600000;
const RAIN_PROB = 70;
const RAIN_WINDOW = 2 * 3600000;
function weatherText(code) {
  const n = Number(code) || 0;
  if (n === 0) return '晴';
  if (n === 1 || n === 2) return '多云';
  if (n === 3) return '阴';
  if (n === 45 || n === 48) return '雾';
  if (n >= 51 && n <= 57) return '毛毛雨';
  if (n >= 61 && n <= 67) return '雨';
  if (n >= 71 && n <= 77) return '雪';
  if (n >= 80 && n <= 82) return '阵雨';
  if (n >= 85 && n <= 86) return '阵雪';
  if (n >= 95) return '雷雨';
  return '有雨';
}
function isWetCode(code) {
  const n = Number(code) || 0;
  return (n >= 51 && n <= 67) || (n >= 71 && n <= 77) || (n >= 80 && n <= 86) || (n >= 95 && n <= 99);
}
function maybeRainAlert(w) {
  try {
    if (!w || !w.ok || !w.current) return;
    if (!settings.modules.weather) return;
    const now = Date.now();
    if (now - lastRainAlert < RAIN_COOLDOWN) return;
    const code = Number(w.current.weather_code);
    const raining = isWetCode(code);
    const hourly = w.hourly || {};
    const times = hourly.time || [], probs = hourly.precipitation_probability || [];
    let maxProb = 0;
    for (let i = 0; i < times.length; i++) {
      const t = new Date(times[i]).getTime();
      if (!Number.isFinite(t)) continue;
      if (t < now - 1800000) continue;
      if (t > now + RAIN_WINDOW) break;
      const prob = Number(probs[i]) || 0;
      // 只看两小时内的降水概率：预报里写着"毛毛雨"但概率只有五成的情况不打扰
      if (prob >= RAIN_PROB) { if (prob > maxProb) maxProb = prob; }
    }
    if (!raining && !maxProb) return;
    lastRainAlert = now;
    writeJson('weather-alert.json', { at: now });
    notify({
      type: 'weather', app: '天气', title: raining ? '正在下雨' : '要下雨了',
      body: raining
        ? `现在${weatherText(code)}，出门带把伞。`
        : `两小时内可能有雨（降水概率 ${maxProb}%），出门带把伞。`,
    });
  } catch (e) { C.log('rain alert fail ' + e.message); }
}
async function refreshWeather() {
  if (weatherBusy) return weatherCache;
  weatherBusy = true;
  try {
    // 之前这里用 Number(null)=0 判成"有效坐标"，结果去查了几内亚湾(0,0)，
    // 天气数值全错（26°C、85% 湿度）。空值、0,0 一律当作没填。
    const rawLat = settings.weather.latitude, rawLon = settings.weather.longitude;
    let lat = (rawLat == null || rawLat === '') ? NaN : Number(rawLat);
    let lon = (rawLon == null || rawLon === '') ? NaN : Number(rawLon);
    if ((lat === 0 && lon === 0) || !Number.isFinite(lat) || !Number.isFinite(lon)) { lat = NaN; lon = NaN; }
    let name = settings.weather.city || '';
    if ((!Number.isFinite(lat) || !Number.isFinite(lon)) && name) {
      const g = await requestJson('https://geocoding-api.open-meteo.com/v1/search?name=' + encodeURIComponent(name) + '&count=1&language=zh&format=json');
      const r = g.results && g.results[0];
      if (!r) throw new Error('找不到这座城市');
      lat = Number(r.latitude); lon = Number(r.longitude);
      if (!Number.isFinite(lat) || !Number.isFinite(lon)) throw new Error('城市坐标解析失败');
      name = r.name + (r.admin1 ? ' · ' + r.admin1 : '');
      settings.weather.latitude = lat; settings.weather.longitude = lon; saveSettings();
    }
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) throw new Error('请先在设置中填写城市');
    const q = `https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}&current=temperature_2m,relative_humidity_2m,apparent_temperature,weather_code,wind_speed_10m&hourly=temperature_2m,precipitation_probability,weather_code&daily=weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max&timezone=auto&forecast_days=5`;
    const data = await requestJson(q);
    let air = null;
    try {
      const aq = await requestJson(`https://air-quality-api.open-meteo.com/v1/air-quality?latitude=${lat}&longitude=${lon}&current=european_aqi,pm2_5,pm10&timezone=auto`);
      air = aq.current || null;
    } catch (_) {}
    weatherCache = { ok: true, name, latitude: lat, longitude: lon, updatedAt: Date.now(), current: data.current, hourly: data.hourly, daily: data.daily, air, units: data.current_units, source: 'Open-Meteo' };
    writeJson('weather-cache.json', weatherCache);
    send('weather', weatherCache);
    maybeRainAlert(weatherCache);
    return weatherCache;
  } catch (e) {
    weatherCache = Object.assign({}, weatherCache || {}, { ok: false, error: e.message, updatedAt: Date.now() });
    send('weather', weatherCache);
    return weatherCache;
  } finally { weatherBusy = false; }
}
async function screenshot(mode) {
  if (mode === 'region') {
    await new Promise((resolve, reject) => {
      const p = spawn('explorer.exe', ['ms-screenclip:'], { windowsHide: false });
      p.on('error', reject); p.on('exit', () => resolve());
    });
    return { ok: true, message: '已打开系统区域截图，完成后自动复制' };
  }
  const display = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
  const size = display.size;
  const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: size.width, height: size.height } });
  const source = sources.find(s => String(s.display_id) === String(display.id)) || sources[0];
  if (!source || source.thumbnail.isEmpty()) throw new Error('无法捕获屏幕');
  if (mode === 'save') {
    const result = await dialog.showSaveDialog({ title: '保存截图', defaultPath: path.join(app.getPath('pictures'), `超级岛截图-${new Date().toISOString().replace(/[:.]/g, '-')}.png`), filters: [{ name: 'PNG', extensions: ['png'] }] });
    if (result.canceled || !result.filePath) return { ok: false, cancelled: true };
    fs.writeFileSync(result.filePath, source.thumbnail.toPNG());
    return { ok: true, message: '截图已保存' };
  }
  // Electron 44 已经移除了 clipboard.writeImage，统一走 clipboard.write({ image })。
  try {
    if (typeof clipboard.write === 'function') clipboard.write({ image: source.thumbnail });
    else if (typeof clipboard.writeImage === 'function') clipboard.writeImage(source.thumbnail);
    else throw new Error('当前运行时没有剪贴板图片接口');
  } catch (e) {
    throw new Error('复制失败：' + e.message);
  }
  return { ok: true, message: '全屏截图已复制' };
}
function toolCommand(o) {
  if (!o || !o.c) return;
  const c = o.c;
  if (c === 'timer') {
    const now = Date.now();
    if (o.a === 'start') { const ms = Math.max(1000, Math.min(24 * 3600000, Number(o.ms) || 300000)); timer = { endAt: now + ms, remaining: ms, running: true, duration: ms }; }
    else if (o.a === 'pause' && timer.running) { timer.remaining = Math.max(0, timer.endAt - now); timer.running = false; }
    else if (o.a === 'resume' && !timer.running && timer.remaining > 0) { timer.endAt = now + timer.remaining; timer.running = true; }
    else if (o.a === 'repeat' && timer.duration > 0) { timer.endAt = now + timer.duration; timer.remaining = timer.duration; timer.running = true; }
    else if (o.a === 'cancel') timer = { endAt: 0, remaining: 0, running: false, duration: 0 };
    saveTimers(); send('v6-timer', timerPublic());
  } else if (c === 'stopwatch') {
    const now = Date.now();
    if (o.a === 'start' && !stopwatch.running) { stopwatch.startAt = now; stopwatch.running = true; }
    else if (o.a === 'pause' && stopwatch.running) { stopwatch.elapsed += now - stopwatch.startAt; stopwatch.running = false; }
    else if (o.a === 'lap') stopwatch.laps.unshift(stopwatch.elapsed + (stopwatch.running ? now - stopwatch.startAt : 0));
    else if (o.a === 'reset') stopwatch = { startAt: 0, elapsed: 0, running: false, laps: [] };
    stopwatch.laps = stopwatch.laps.slice(0, 50); saveTimers(); send('v6-timer', timerPublic());
  } else if (c === 'clipboard') {
    if (o.a === 'copy') { const x = clipboardItems.find(i => i.id === o.id); if (x) { Promise.resolve(clipboard.writeText(x.text)).catch(() => {}); lastClip = x.text; } }
    else if (o.a === 'pin') { const x = clipboardItems.find(i => i.id === o.id); if (x) x.pinned = !x.pinned; }
    else if (o.a === 'delete') clipboardItems = clipboardItems.filter(i => i.id !== o.id);
    else if (o.a === 'clear') clipboardItems = clipboardItems.filter(i => i.pinned);
    saveClipboard(); sendState();
  } else if (c === 'todo') {
    if (o.a === 'add' && boundedText(o.text, 300).trim()) todos.unshift({ id: Date.now().toString(36), text: boundedText(o.text, 300).trim(), due: Number(o.due) || 0, done: false, reminded: false });
    else if (o.a === 'toggle') { const x = todos.find(i => i.id === o.id); if (x) x.done = !x.done; }
    else if (o.a === 'delete') todos = todos.filter(i => i.id !== o.id);
    else if (o.a === 'clearDone') todos = todos.filter(i => !i.done);
    todos = todos.slice(0, 200); saveTodos(); sendState();
  } else if (c === 'notice-clear') { notices = []; saveNotices(); sendState(); }
  else if (c === 'settings') {
    settings = merge(settings, o.patch || {});
    settings.clipboard.limit = Math.max(5, Math.min(100, Number(settings.clipboard.limit) || 30));
    settings.notifications.historyLimit = Math.max(10, Math.min(300, Number(settings.notifications.historyLimit) || 100));
    saveSettings();
    sendState();
  } else if (c === 'game') {
    if (o.a === 'scan') scanGames();
    else if (o.a === 'addRoot' && o.value) settings.game.roots = [...new Set([...(settings.game.roots || []), boundedText(o.value, 800)])];
    else if (o.a === 'addName' && o.value) settings.game.names = [...new Set([...(settings.game.names || []), boundedText(o.value, 160)])];
    else if (o.a === 'removeRoot') settings.game.roots = settings.game.roots.filter(x => x !== o.value);
    else if (o.a === 'removeName') settings.game.names = settings.game.names.filter(x => x !== o.value);
    else if (o.a === 'mode') settings.game.mode = o.value === 'hide' ? 'hide' : 'quit';
    else if (o.a === 'fullscreen') settings.game.fullscreenHide = !!o.value;
    saveSettings(); sendState();
  } else if (c === 'system') systemCommand(o);
  else if (c === 'system-panel') systemCommand({ a: 'panel', active: !!o.active });
  else if (c === 'weather') refreshWeather();
  else if (c === 'lyrics') {
    const q = boundedText(o.query, 300); if (q) shell.openExternal('https://www.bing.com/search?q=' + encodeURIComponent(q + ' 歌词'));
  } else if (c === 'clear-art') {
    try { fs.unlinkSync(file('art.json')); } catch (_) {}
    send('art-cleared', {});
  } else if (c === 'clear-lyrics') {
    if (C.clearLyrics) C.clearLyrics();
  }
}
async function toolInvoke(_event, o) {
  try {
    if (!o || !o.c) throw new Error('无效命令');
    if (o.c === 'screenshot') return await screenshot(o.mode);
    if (o.c === 'game-scan-status') return gameScanStatus();
    if (o.c === 'weather-refresh') return { ok: true, weather: await refreshWeather() };
    if (o.c === 'settings-export') {
      const r = await dialog.showSaveDialog({ title: '导出超级岛设置', defaultPath: '超级岛设置.json', filters: [{ name: 'JSON', extensions: ['json'] }] });
      if (r.canceled || !r.filePath) return { ok: false, cancelled: true };
      fs.writeFileSync(r.filePath, JSON.stringify(settings, null, 2)); return { ok: true };
    }
    if (o.c === 'settings-import') {
      const r = await dialog.showOpenDialog({ title: '导入超级岛设置', properties: ['openFile'], filters: [{ name: 'JSON', extensions: ['json'] }] });
      if (r.canceled || !r.filePaths[0]) return { ok: false, cancelled: true };
      const imported = JSON.parse(fs.readFileSync(r.filePaths[0], 'utf8'));
      settings = merge(DEFAULTS, imported); saveSettings(); sendState(); return { ok: true };
    }
    if (o.c === 'settings-reset') { settings = clone(DEFAULTS); saveSettings(); sendState(); return { ok: true }; }
    throw new Error('未知命令');
  } catch (e) { return { ok: false, error: e.message }; }
}

function init(context) {
  C = context;
  settings = merge(DEFAULTS, readJson('settings.json', {}));
  clipboardItems = readJson('clipboard.json', []).slice(0, 100);
  todos = readJson('todos.json', []).slice(0, 200);
  notices = readJson('notifications.json', []).slice(0, 300);
  weatherCache = readJson('weather-cache.json', null);
  lastRainAlert = (readJson('weather-alert.json', {}) || {}).at || 0;
  loadTimers(); syncGameConfig();
  ipcMain.on('tool-cmd', (_e, o) => toolCommand(o));
  ipcMain.handle('tool-invoke', toolInvoke);
  let tickCount = 0;
  setInterval(async () => {
    tickCount++;
    // 剪贴板与待办：每秒检查一次（降低系统剪贴板锁开销）
    if (tickCount % 2 === 0) {
      if (settings.modules.clipboard && !clipBusy) {
        clipBusy = true;
        try {
          const text = clipboard.readText();
          if (text && text !== lastClip && !matchRule(clipWindow, settings.clipboard.exclude)) {
            lastClip = text;
            const clean = boundedText(text, 20000);
            const old = clipboardItems.find(x => x.text === clean);
            const pinned = old && old.pinned;
            clipboardItems = clipboardItems.filter(x => x.text !== clean);
            clipboardItems.unshift({ id: Date.now().toString(36), text: clean, ts: Date.now(), pinned: !!pinned });
            const limit = Number(settings.clipboard.limit) || 30;
            const pinnedItems = clipboardItems.filter(x => x.pinned).slice(0, limit);
            const normal = clipboardItems.filter(x => !x.pinned).slice(0, limit);
            clipboardItems = [...pinnedItems, ...normal].sort((a, b) => b.ts - a.ts);
            saveClipboard(); send('v6-clipboard', clipboardItems);
          }
        } catch (_) {} finally { clipBusy = false; }
      }
      if (todos.length) {
        const now = Date.now();
        let todoDirty = false;
        for (const t of todos) {
          if (!t.done && t.due && !t.reminded && t.due <= now) {
            t.reminded = true;
            todoDirty = true;
            notify({ type: 'todo', app: '待办', title: '待办到期', body: t.text });
          }
        }
        if (todoDirty) saveTodos();
      }
    }
    // 仅在倒计时或秒表运行时才推送 v6-timer，空闲时零 IPC 唤醒渲染进程
    if (timer.running || stopwatch.running) {
      const pub = timerPublic();
      if (timer.running && pub.timer.remaining <= 0) {
        timer.running = false; timer.remaining = 0; saveTimers();
        notify({ type: 'timer', app: '倒计时', title: '时间到', body: `${Math.round(timer.duration / 60000) || 1} 分钟倒计时结束。` });
        send('v6-timer', timerPublic());
      } else {
        send('v6-timer', pub);
      }
    }
  }, 500);
  setInterval(() => { if (settings.modules.weather) refreshWeather(); }, Math.max(10, Number(settings.weather.refreshMinutes) || 30) * 60000).unref();
  setTimeout(() => { sendState(); if (settings.modules.weather) refreshWeather(); }, 600);
  return { handleSystem, handleNotif, notify, recover, publicState };
}

module.exports = { init };
