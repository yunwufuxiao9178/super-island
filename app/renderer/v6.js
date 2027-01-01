'use strict';
/* V6 integrated tools & settings UI. Uses clean hooks from island.js; no monkey-patching. */
const v6 = {
  tool: '', settings: null, clipboard: [], todos: [], notices: [], weather: null, system: null,
  timers: { timer: { remaining: 0, running: false, duration: 0 }, stopwatch: { elapsed: 0, running: false, laps: [] } },
  miniText: '', miniIcon: '◷', gameHidden: false, noticeBurst: [],
  musicCollapseTimer: 0, defaultView: '', volDrag: false, toolFrom: 'menu',
  sysPanelActive: false, sysPanelKeepAlive: 0, timerUiLoop: 0,
};

const v6Hooks = window.__islandHooks;

function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }
function bytes(n) {
  n = Number(n) || 0;
  if (n >= 1073741824) return (n / 1073741824).toFixed(1) + ' GB';
  if (n >= 1048576) return (n / 1048576).toFixed(1) + ' MB';
  if (n >= 1024) return (n / 1024).toFixed(1) + ' KB';
  return Math.round(n) + ' B';
}
function rate(n) { return bytes(n) + '/s'; }
function msTime(ms, showMs) {
  ms = Math.max(0, Number(ms) || 0);
  const sec = Math.floor(ms / 1000), h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
  const base = h ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${m}:${String(s).padStart(2, '0')}`;
  return showMs ? base + '.' + String(Math.floor(ms % 1000 / 100)) : base;
}
function dayTime(ts) { const d = new Date(ts); return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`; }
function toast(text) {
  const old = islandEl.querySelector('.toast'); if (old) old.remove();
  const el = document.createElement('div'); el.className = 'toast'; el.textContent = text; islandEl.appendChild(el);
  setTimeout(() => el.remove(), 2400);
}
function noticeFallback(n) {
  return n.type === 'wechat' ? '微' : n.type === 'timer' ? '◷' : n.type === 'todo' ? '✓' : String(n.app || '●').trim().charAt(0).toUpperCase() || '●';
}
function paintNoticeIcon(n) {
  const el = $('ntIcon');
  const fallback = noticeFallback(n);
  el.classList.remove('has-image');
  el.textContent = fallback;
  if (!n.icon) return;
  const img = document.createElement('img');
  img.alt = '';
  img.onerror = () => { if (img.isConnected) { el.classList.remove('has-image'); el.textContent = fallback; } };
  img.src = n.icon;
  el.textContent = '';
  el.classList.add('has-image');
  el.appendChild(img);
}
function noticeIconHtml(n) {
  const fb = `<span class="ni-fb">${esc(noticeFallback(n))}</span>`;
  if (!n.icon) return `<div class="ni-ico">${fb}</div>`;
  return `<div class="ni-ico has-image">${fb}<img alt="" src="${esc(n.icon)}" onerror="this.parentNode.classList.remove('has-image');this.remove();"></div>`;
}

/* ---------------- on-demand system panel sampling ---------------- */
function setSystemPanelActive(active) {
  const next = !!active;
  if (next === v6.sysPanelActive) return;
  v6.sysPanelActive = next;
  api.toolCmd({ c: 'system-panel', active: next });
  clearInterval(v6.sysPanelKeepAlive);
  v6.sysPanelKeepAlive = 0;
  if (next) {
    v6.sysPanelKeepAlive = setInterval(() => {
      if (v6.sysPanelActive) api.toolCmd({ c: 'system-panel', active: true });
    }, 60000);
  }
}

/* 仅在计时器卡片打开且秒表/倒计时运行时才激活 100ms UI 刷新，平时零开销 */
function syncTimerUiLoop() {
  const need = state.view === 'toolCard' && v6.tool === 'timer' &&
               (v6.timers.timer.running || v6.timers.stopwatch.running);
  if (need && !v6.timerUiLoop) {
    v6.timerUiLoop = setInterval(() => {
      const tb = $('timerBig'); if (tb) tb.textContent = msTime(v6.timers.timer.remaining);
      const sb = $('swBig'); if (sb) sb.textContent = msTime(v6.timers.stopwatch.elapsed, true);
    }, 120);
  } else if (!need && v6.timerUiLoop) {
    clearInterval(v6.timerUiLoop);
    v6.timerUiLoop = 0;
  }
}

function openTool(tool) {
  v6.tool = tool;
  v6.toolFrom = state.view === 'menuFull' ? 'menuFull' : 'menu';
  state.view = 'toolCard';
  $('toolBody').scrollTop = 0;
  setSystemPanelActive(tool === 'system' || tool === 'monitor');
  renderTool();
  applyView();
  syncTimerUiLoop();
  if (tool === 'weather') api.toolCmd({ c: 'weather' });
}
function backToMenu() {
  state.view = v6.toolFrom === 'menuFull' ? 'menuFull' : 'menu';
  v6.tool = '';
  setSystemPanelActive(false);
  syncTimerUiLoop();
  applyView();
}
function setToolHtml(title, html) { $('toolTitle').textContent = title; $('toolBody').innerHTML = html; }
function radioState(kind) {
  const r = v6.system && (v6.system.radios || []).find(x => String(x.kind).toLowerCase() === kind.toLowerCase());
  return r ? String(r.state).toLowerCase() === 'on' : false;
}
function weatherCode(code) {
  const n = Number(code);
  if (n === 0) return '晴'; if ([1, 2].includes(n)) return '多云'; if (n === 3) return '阴';
  if ([45, 48].includes(n)) return '雾'; if ([51, 53, 55, 56, 57].includes(n)) return '毛毛雨';
  if ([61, 63, 65, 66, 67, 80, 81, 82].includes(n)) return '雨'; if ([71, 73, 75, 77, 85, 86].includes(n)) return '雪';
  if ([95, 96, 99].includes(n)) return '雷雨'; return '—';
}
function setting(path, fallback) {
  let o = v6.settings;
  for (const p of path.split('.')) { if (!o) return fallback; o = o[p]; }
  return o == null ? fallback : o;
}
function patchSetting(path, value) {
  const parts = path.split('.'), patch = {}; let o = patch;
  for (let i = 0; i < parts.length - 1; i++) { o = o[parts[i]] = {}; }
  o[parts[parts.length - 1]] = value;
  api.toolCmd({ c: 'settings', patch });
}

function renderTool() {
  if (!v6.tool) return;
  const body = $('toolBody');
  const scroll = body.scrollTop;
  if (v6.tool === 'system') renderSystem();
  else if (v6.tool === 'monitor') renderMonitor();
  else if (v6.tool === 'timer') renderTimer();
  else if (v6.tool === 'clipboard') renderClipboard();
  else if (v6.tool === 'weather') renderWeather();
  else if (v6.tool === 'notifications') renderNotices();
  else if (v6.tool === 'game') { renderGame(); refreshScanInfo(); }
  else if (v6.tool === 'screenshot') renderScreenshot();
  else if (v6.tool === 'todo') renderTodos();
  else if (v6.tool === 'settings') renderSettings();
  else if (v6.tool === 'clockStyle') renderClockStyle();
  body.scrollTop = scroll;
}

function renderSystem() {
  const s = v6.system || {}, b = s.battery || {};
  const battery = b.present ? `${b.percent}%${b.charging ? ' · 充电中' : ''}${b.minutes ? ' · 约 ' + Math.floor(b.minutes / 60) + '小时' + (b.minutes % 60) + '分' : ''}` : '未检测到电池（台式机）';
  setToolHtml('系统与电源', `
    <div class="tool-section">声音与亮度</div>
    <div class="tool-row"><span class="tool-label">系统音量</span><input class="tool-range" id="sysVolume" type="range" min="0" max="100" value="${Math.round((s.volume || 0) * 100)}"><span class="tool-value" id="sysVolumeText">${Math.round((s.volume || 0) * 100)}%</span></div>
    <div class="tool-row wrap"><button class="tool-btn ${s.muted ? 'sel' : ''}" data-v6="sys-mute">${s.muted ? '取消静音' : '系统静音'}</button></div>
    <div class="tool-row"><span class="tool-label">屏幕亮度</span><input class="tool-range" id="sysBrightness" type="range" min="0" max="100" value="${s.brightness == null ? 0 : s.brightness}" ${s.brightness == null ? 'disabled' : ''}><span class="tool-value">${s.brightness == null ? '不可用' : s.brightness + '%'}</span></div>
    <div class="tool-section">连接</div>
    <div class="tool-row wrap"><button class="tool-btn ${radioState('wifi') ? 'sel' : ''}" data-v6="radio" data-kind="WiFi">Wi-Fi ${radioState('wifi') ? '开' : '关'}</button><button class="tool-btn ${radioState('bluetooth') ? 'sel' : ''}" data-v6="radio" data-kind="Bluetooth">蓝牙 ${radioState('bluetooth') ? '开' : '关'}</button><button class="tool-btn" data-v6="night">夜间模式设置</button></div>
    <div class="tool-note">无线开关依赖 Windows Radio API；驱动或组织策略不允许时，请使用系统设置。</div>
    <div class="tool-section">电池与电源</div><div class="tool-row"><span class="tool-label">电池</span><span class="tool-value">${esc(battery)}</span></div>
    <div class="tool-row wrap"><button class="tool-btn" data-v6="power" data-value="saver">节能</button><button class="tool-btn" data-v6="power" data-value="balanced">平衡</button><button class="tool-btn" data-v6="power" data-value="high">高性能</button></div>`);
}
function metric(name, value, sub) { return `<div class="metric"><div class="metric-name">${name}</div><div class="metric-value">${value}</div><div class="metric-sub">${sub}</div></div>`; }
function renderMonitor() {
  const s = v6.system || {}, m = s.memory || {}, n = s.network || {}, d = s.disk || {};
  setToolHtml('性能监控', `<div class="metric-grid">
    ${metric('CPU', s.cpu == null ? '—' : s.cpu + '%', '处理器利用率')}
    ${metric('GPU', s.gpu == null ? '不支持' : s.gpu + '%', '引擎利用率合计')}
    ${metric('内存', m.percent == null ? '—' : m.percent + '%', `${bytes(m.used)} / ${bytes(m.total)}`)}
    ${metric('温度', s.temperature == null ? '不支持' : s.temperature + '°C', 'ACPI 热区，非核心温度')}
    ${metric('下载', rate(n.down), '活动网络接口合计')}
    ${metric('上传', rate(n.up), '活动网络接口合计')}
    ${metric('磁盘', d.percent == null ? '—' : d.percent + '%', d.name ? `${d.name} 可用 ${bytes(d.free)}` : '')}
    ${metric('前台', '应用', esc(s.foreground || '—'))}
    </div><div class="tool-note">按需采样：仅在打开本面板时以每 2 秒采样，关闭后自动休眠省电。</div>`);
}
function renderTimer() {
  const t = v6.timers.timer, s = v6.timers.stopwatch;
  setToolHtml('倒计时 / 秒表', `<div class="tool-section">倒计时</div>
    <div class="weather-now"><div class="weather-temp" id="timerBig">${msTime(t.remaining)}</div><div class="weather-city">${t.running ? '正在倒计时' : t.remaining > 0 ? '已暂停' : '设置时长后开始'}</div></div>
    <div class="tool-row"><input id="timerMinutes" class="tool-input grow" type="number" min="0.1" max="1440" step="0.5" value="25"><button class="tool-btn primary" data-v6="timer-start">开始</button></div>
    <div class="tool-row wrap">${[5, 15, 25, 45, 60].map(x => `<button class="tool-btn" data-v6="timer-preset" data-value="${x}">${x} 分钟</button>`).join('')}</div>
    <div class="tool-row wrap"><button class="tool-btn" data-v6="timer-pause">${t.running ? '暂停' : '继续'}</button><button class="tool-btn" data-v6="timer-repeat">再来一轮</button><button class="tool-btn danger" data-v6="timer-cancel">取消</button></div>
    <div class="tool-section">秒表</div><div class="weather-now"><div class="weather-temp" id="swBig">${msTime(s.elapsed, true)}</div><div class="weather-city">${s.running ? '计时中' : '已停止'}</div></div>
    <div class="tool-row wrap"><button class="tool-btn primary" data-v6="sw-start">${s.running ? '暂停' : '开始'}</button><button class="tool-btn" data-v6="sw-lap">计次</button><button class="tool-btn danger" data-v6="sw-reset">重置</button></div>
    <div class="list lap-list">${s.laps.map((x, i) => `<div class="list-item"><div class="list-title">计次 ${s.laps.length - i}</div><div class="list-meta">${msTime(x, true)}</div></div>`).join('')}</div>`);
}
function renderClipboard() {
  setToolHtml('剪贴板历史', `<div class="tool-row between"><span class="tool-note">仅保存文本 · 最多 ${setting('clipboard.limit', 30)} 条</span><button class="tool-btn danger" data-v6="clip-clear">清空未置顶</button></div>
    <div class="list">${v6.clipboard.length ? v6.clipboard.map(x => `<div class="list-item"><div class="list-text">${esc(x.text)}</div><div class="list-meta">${dayTime(x.ts)} ${x.pinned ? '· 已置顶' : ''}<span class="list-actions"><button data-v6="clip-copy" data-id="${x.id}">复制</button><button data-v6="clip-pin" data-id="${x.id}">${x.pinned ? '取消置顶' : '置顶'}</button><button data-v6="clip-delete" data-id="${x.id}">删除</button></span></div></div>`).join('') : '<div class="empty">复制一段文本后会出现在这里</div>'}</div>
    <div class="tool-note">记录只保存在本机。密码管理器等排除应用可在设置中调整；单条最长 20,000 字符。</div>`);
}
function renderWeather() {
  const w = v6.weather;
  if (!w || !w.current) { setToolHtml('天气', `<div class="empty">${esc(w && w.error || '正在获取天气…')}</div><div class="tool-row"><button class="tool-btn" data-v6="weather-refresh">重新获取</button></div><div class="tool-note">在设置中心修改城市。数据：Open-Meteo。</div>`); return; }
  const c = w.current, daily = w.daily || {}, dates = daily.time || [], hourly = w.hourly || {};
  const nextHours = (hourly.time || []).map((t, i) => ({ t, i })).filter(x => new Date(x.t).getTime() >= Date.now() - 3600000).slice(0, 6);
  setToolHtml('天气', `<div class="weather-now"><div class="weather-city">${esc(w.name)} · ${weatherCode(c.weather_code)}</div><div class="weather-temp">${Math.round(c.temperature_2m)}°</div><div>体感 ${Math.round(c.apparent_temperature)}° · 湿度 ${c.relative_humidity_2m}% · 风 ${Math.round(c.wind_speed_10m)} km/h</div>${w.air ? `<div class="tool-note">欧洲 AQI ${Math.round(w.air.european_aqi)} · PM2.5 ${w.air.pm2_5} · PM10 ${w.air.pm10}</div>` : ''}</div>
    <div class="weather-days">${dates.map((d, i) => `<div class="weather-day">${new Date(d).toLocaleDateString('zh-CN', { weekday: 'short' })}<b>${weatherCode(daily.weather_code[i])}</b>${Math.round(daily.temperature_2m_min[i])}° / ${Math.round(daily.temperature_2m_max[i])}°<br>降水 ${daily.precipitation_probability_max[i] == null ? '—' : daily.precipitation_probability_max[i] + '%'}</div>`).join('')}</div>
    <div class="tool-section">逐小时</div><div class="weather-days" style="grid-template-columns:repeat(6,1fr)">${nextHours.map(x => `<div class="weather-day">${new Date(x.t).getHours()}:00<b>${Math.round(hourly.temperature_2m[x.i])}°</b>${weatherCode(hourly.weather_code[x.i])}<br>${hourly.precipitation_probability[x.i] == null ? '—' : hourly.precipitation_probability[x.i] + '%'}</div>`).join('')}</div>
    <div class="tool-row between"><span class="tool-note">更新于 ${dayTime(w.updatedAt)} · Open-Meteo</span><button class="tool-btn" data-v6="weather-refresh">刷新</button></div>`);
}
function renderNotices() {
  setToolHtml('通知历史', `<div class="tool-row between"><span class="tool-note">${v6.notices.length} 条 · 本地保存</span><button class="tool-btn danger" data-v6="notice-clear">清空</button></div><div class="list">${v6.notices.length ? v6.notices.map(n => `<div class="list-item notice-item" ${n.chat ? `data-v6="notice-open" data-chat="${esc(n.chat)}"` : ''}>${noticeIconHtml(n)}<div class="notice-main"><div class="list-title">${esc(n.app || n.title)}</div><div class="list-text">${esc(n.body || n.title)}</div><div class="list-meta">${dayTime(n.ts)} · ${esc(n.type)}</div></div></div>`).join('') : '<div class="empty">暂无通知</div>'}</div>`);
}
function renderGame() {
  const g = setting('game', { roots: [], names: [] });
  setToolHtml('游戏模式', `<div class="tool-row between"><span class="tool-note" id="scanInfo">自动扫描：读取中…</span><button class="tool-btn" data-v6="game-scan">重新扫描</button></div>
    <div class="tool-row"><span class="tool-label">检测到游戏</span><button class="tool-btn ${g.mode === 'quit' ? 'sel' : ''}" data-v6="game-mode" data-value="quit">退出后台</button><button class="tool-btn ${g.mode === 'hide' ? 'sel' : ''}" data-v6="game-mode" data-value="hide">仅隐藏岛</button></div>
    <div class="setting-grid"><span>全屏视频时也隐藏</span><input type="checkbox" data-game-fullscreen ${g.fullscreenHide ? 'checked' : ''}></div><div class="setting-grid"><span>退出后恢复延迟（秒）</span><input class="tool-input" type="number" min="2" max="60" data-setting="game.restartDelay" value="${g.restartDelay || 4}"></div>
    <div class="tool-section">自定义游戏目录</div><div class="tool-row"><input id="gameRoot" class="tool-input grow" placeholder="例如 D:\\Games"><button class="tool-btn" data-v6="game-add-root">添加</button></div><div class="list">${(g.roots || []).map(x => `<div class="list-item"><div class="list-text">${esc(x)}</div><div class="list-meta"><span class="list-actions"><button data-v6="game-del-root" data-value="${esc(x)}">删除</button></span></div></div>`).join('')}</div>
    <div class="tool-section">自定义进程名（不含 .exe）</div><div class="tool-row"><input id="gameName" class="tool-input grow" placeholder="例如 MyGame"><button class="tool-btn" data-v6="game-add-name">添加</button></div><div class="list">${(g.names || []).map(x => `<div class="list-item"><div class="list-title">${esc(x)}</div><div class="list-meta"><span class="list-actions"><button data-v6="game-del-name" data-value="${esc(x)}">删除</button></span></div></div>`).join('')}</div>
    <div class="tool-note">游戏退出后自动恢复。健康状态中可查看触发进程，便于排查误判。</div>`);
}
async function refreshScanInfo() {
  const el = $('scanInfo');
  if (!el) return;
  const r = await api.toolInvoke({ c: 'game-scan-status' });
  if (!el.isConnected) return;
  if (r && r.ok) el.textContent = `自动扫描：${r.roots} 个游戏目录 · ${r.names} 个可执行名 · ${dayTime(r.at)}`;
  else el.textContent = '自动扫描：还没有结果，点「重新扫描」';
}
function renderScreenshot() {
  setToolHtml('截图', `<div class="tool-section">区域截图</div><button class="tool-btn primary" data-v6="shot" data-mode="region">打开系统区域截图</button><div class="tool-note">框选后自动复制到剪贴板，使用 Windows 自带截图体验。</div><div class="tool-section">当前显示器全屏</div><div class="tool-row wrap"><button class="tool-btn" data-v6="shot" data-mode="copy">全屏并复制</button><button class="tool-btn" data-v6="shot" data-mode="save">全屏并保存</button></div><div class="tool-note">全屏截图根据鼠标所在显示器捕获，保存时可选目录。</div>`);
}
function renderTodos() {
  setToolHtml('待办与便签', `<div class="tool-row"><input id="todoText" class="tool-input grow" maxlength="300" placeholder="记一件要做的事"></div><div class="tool-row"><input id="todoDue" class="tool-input grow" type="datetime-local"><button class="tool-btn primary" data-v6="todo-add">添加</button></div><div class="tool-row between"><span class="tool-note">${v6.todos.filter(x => !x.done).length} 项未完成</span><button class="tool-btn" data-v6="todo-clear">清除已完成</button></div><div class="list">${v6.todos.length ? v6.todos.map(x => `<div class="list-item todo-item ${x.done ? 'done' : ''}"><input class="todo-check" type="checkbox" data-todo="${x.id}" ${x.done ? 'checked' : ''}><div style="min-width:0;flex:1"><div class="list-title">${esc(x.text)}</div><div class="list-meta">${x.due ? '截止 ' + new Date(x.due).toLocaleString('zh-CN') : '无截止时间'}<span class="list-actions"><button data-v6="todo-delete" data-id="${x.id}">删除</button></span></div></div></div>`).join('') : '<div class="empty">暂无待办</div>'}</div>`);
}
function check(path, label, defVal = false) { return `<div class="setting-grid"><span>${label}</span><input type="checkbox" data-setting="${path}" ${setting(path, defVal) ? 'checked' : ''}></div>`; }
function renderSettings() {
  setToolHtml('设置中心', `<div class="tool-section">模块</div>
    ${check('modules.system', '系统控制与电源', true)}${check('modules.clipboard', '剪贴板历史', true)}${check('modules.notifications', '通用通知', true)}${check('modules.weather', '天气', true)}${check('modules.monitor', '性能监控', true)}
    <div class="tool-section">外观与行为</div>
    <div class="setting-grid"><span>默认主视图</span><select class="tool-input" data-setting="appearance.defaultView"><option value="clock" ${setting('appearance.defaultView', 'clock') === 'clock' ? 'selected' : ''}>时间 / 状态</option><option value="music" ${setting('appearance.defaultView', 'clock') === 'music' ? 'selected' : ''}>音乐</option></select></div>
    <div class="setting-grid"><span>动画速度</span><select class="tool-input" data-setting="appearance.animationScale"><option value="0" ${setting('appearance.animationScale', 1) === 0 ? 'selected' : ''}>减少动态效果</option><option value="0.7" ${setting('appearance.animationScale', 1) === 0.7 ? 'selected' : ''}>较慢</option><option value="1" ${setting('appearance.animationScale', 1) === 1 ? 'selected' : ''}>标准</option><option value="1.4" ${setting('appearance.animationScale', 1) === 1.4 ? 'selected' : ''}>较快</option></select></div>
    <div class="setting-grid"><span>通知停留（秒）</span><input class="tool-input" type="number" min="1" max="60" data-setting="notifications.durationSeconds" value="${Math.round((Number(setting('notifications.duration', 5200)) || 5200) / 100) / 10}"></div>
    <div class="tool-section">音乐与歌词</div>
    ${check('music.showLyrics', '播放音乐时显示实时歌词（单击切回时间）', true)}
    <div class="setting-grid"><span>优先播放器（如 applemusic）</span><input class="tool-input" data-setting="music.preferredPlayer" value="${esc(setting('music.preferredPlayer', ''))}"></div>
    <div class="setting-grid"><span>暂停后收起音乐卡（秒，0 为关闭）</span><input class="tool-input" type="number" min="0" max="3600" data-setting="music.autoCollapseSeconds" value="${setting('music.autoCollapseSeconds', 0)}"></div>
    <div class="tool-row wrap"><button class="tool-btn" data-v6="clear-art">清理封面缓存</button><button class="tool-btn" data-v6="clear-lyrics">清理歌词缓存</button></div>
    <div class="tool-section">天气</div>
    <div class="setting-grid"><span>城市</span><input class="tool-input" data-setting="weather.city" value="${esc(setting('weather.city', ''))}"></div>
    <div class="tool-section">通知过滤（逗号分隔）</div>
    <div class="setting-grid"><span>免打扰开始</span><input class="tool-input" type="time" data-setting="notifications.dndStart" value="${setting('notifications.dndStart', '')}"></div>
    <div class="setting-grid"><span>免打扰结束</span><input class="tool-input" type="time" data-setting="notifications.dndEnd" value="${setting('notifications.dndEnd', '')}"></div>
    <div class="setting-grid"><span>应用白名单（留空为全部）</span><input class="tool-input" data-setting-list="notifications.allow" value="${esc((setting('notifications.allow', []) || []).join(','))}"></div>
    <div class="setting-grid"><span>应用黑名单</span><input class="tool-input" data-setting-list="notifications.block" value="${esc((setting('notifications.block', []) || []).join(','))}"></div>
    <div class="setting-grid"><span>微信会话白名单</span><input class="tool-input" data-setting-list="notifications.wechatAllow" value="${esc((setting('notifications.wechatAllow', []) || []).join(','))}"></div>
    <div class="setting-grid"><span>微信关键词强提醒</span><input class="tool-input" data-setting-list="notifications.wechatKeywords" value="${esc((setting('notifications.wechatKeywords', []) || []).join(','))}"></div>
    <div class="tool-section">剪贴板排除应用（逗号分隔）</div>
    <div class="setting-grid"><span>进程名关键词</span><input class="tool-input" data-setting-list="clipboard.exclude" value="${esc((setting('clipboard.exclude', []) || []).join(','))}"></div>
    <div class="tool-section">隐私与维护</div>
    <div class="tool-note">微信正文和通知正文默认不写入调试日志。</div>
    <div class="tool-row wrap"><button class="tool-btn" data-v6="settings-export">导出配置</button><button class="tool-btn" data-v6="settings-import">导入配置</button><button class="tool-btn danger" data-v6="settings-reset">恢复默认</button></div>
    <div class="tool-note">Super Island V7.0.0 开源版 · MIT</div>`);
}
function renderClockStyle() {
  const selected = setting('appearance.clockStyle', 'digital') === 'analog' ? 'analog' : 'digital';
  const now = new Date();
  const time = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
  setToolHtml('时钟样式', `<div class="clock-style-grid">
    <button type="button" class="clock-style-option ${selected === 'digital' ? 'sel' : ''}" data-v6="clock-style" data-value="digital">
      <span class="clock-preview digital">${time}</span><span class="clock-style-name">数字时钟</span><span class="clock-style-desc">清晰、直接的大号时间</span>
    </button>
    <button type="button" class="clock-style-option ${selected === 'analog' ? 'sel' : ''}" data-v6="clock-style" data-value="analog">
      <span class="clock-preview"><svg class="watch" viewBox="0 0 32 32" aria-hidden="true"><circle class="watch-rim" cx="16" cy="16" r="14.8"></circle><g class="watch-ticks">${watchTicksMarkup()}</g><line class="watch-hour" x1="16" y1="16" x2="16" y2="10" transform="rotate(305 16 16)"></line><line class="watch-minute" x1="16" y1="16" x2="16" y2="7" transform="rotate(60 16 16)"></line><line class="watch-second" x1="16" y1="19" x2="16" y2="6" transform="rotate(180 16 16)"></line><circle class="watch-pin" cx="16" cy="16" r="1.25"></circle></svg></span>
      <span class="clock-style-name">指针腕表</span><span class="clock-style-desc">象牙白指针与香槟金细节</span>
    </button></div><div class="tool-note">点击样式后立即应用到主岛，并在下次启动时保留。</div>`);
}

function playerShort(s) {
  const raw = String((s && (s.appId || s.name)) || '');
  const low = raw.toLowerCase();
  if (low.includes('applemusic')) return 'Apple Music';
  if (low.includes('spotify')) return 'Spotify';
  if (low.includes('cloudmusic') || low.includes('netease')) return '网易云音乐';
  if (low.includes('qqmusic')) return 'QQ 音乐';
  if (/chrome|msedge|edge|firefox|brave/.test(low)) return '浏览器';
  const name = String((s && s.name) || '').replace(/^AppleInc\./, '').replace(/\.Win.*$/i, '');
  return (name || '播放器').slice(0, 10);
}
function paintMusicExtras() {
  const m = state.music;
  const chip = $('mcSession'); if (!chip) return;
  const sessions = m.sessions || [];
  const cur = sessions.find(s => s.appId === m.appId) || sessions[0];
  chip.textContent = sessions.length ? playerShort(cur) : '无播放器';
  chip.title = sessions.length > 1
    ? '播放器：' + sessions.map(playerShort).join(' / ') + '（点一下切换）'
    : '没有可切换的媒体会话';
  chip.classList.toggle('on', sessions.length > 1);
  chip.disabled = sessions.length < 2;
  $('mcShuffle').classList.toggle('on', !!m.shuffle); $('mcShuffle').disabled = m.canShuffle === false;
  $('mcRepeat').classList.toggle('on', !!(m.repeat && m.repeat !== 'None')); $('mcRepeat').disabled = m.canRepeat === false;
  $('mcRepeat').textContent = m.repeat === 'Track' ? '↻¹' : '↻';
  $('mcMute').classList.toggle('on', !!m.muted);
  $('mcLyrics').classList.toggle('on', !!(state.lyricsEnabled && !state.manualClock));
}

function applyMotion() {
  const scale = Number(setting('appearance.animationScale', 1));
  window.__motionScale = scale;
  document.body.classList.toggle('reduce-motion', scale === 0);
  setSpringPreset('expand');
}
function applyClockStyle() {
  const style = setting('appearance.clockStyle', 'digital') === 'analog' ? 'analog' : 'digital';
  const changed = state.clockStyle !== style;
  state.clockStyle = style;
  GEO.clock = style === 'analog' ? { w: 56, h: 56, r: 28 } : { w: 104, h: 36, r: 18 };
  islandEl.classList.toggle('clock-analog', style === 'analog');
  if (style === 'analog') paintClock();
  if (changed && !isCardOpen()) applyView();
}
function applyLyricsSetting() {
  const enabled = setting('music.showLyrics', true) !== false;
  const changed = state.lyricsEnabled !== enabled;
  state.lyricsEnabled = enabled;
  if (changed) {
    if (enabled && state.music.playing && !state.manualClock) {
      state.main = 'music';
      state.secondary = 'music';
    } else if (!enabled && state.main === 'music') {
      state.main = 'clock';
      state.secondary = state.music.playing ? 'music' : null;
    }
    paintMusicExtras();
    if (!isCardOpen()) applyView();
  }
}

function updateSummaries() {
  $('clockStyleSub').textContent = setting('appearance.clockStyle', 'digital') === 'analog' ? '指针' : '数字';
  $('menuClipSub').textContent = v6.clipboard.length + ' 条';
  $('menuTodoSub').textContent = v6.todos.filter(x => !x.done).length + ' 项';
  $('menuNoticeSub').textContent = v6.notices.length + ' 条';
  const w = v6.weather;
  $('menuWeatherSub').textContent = w && w.current ? `${Math.round(w.current.temperature_2m)}° ${weatherCode(w.current.weather_code)}` : '未更新';
  const t = v6.timers.timer, sw = v6.timers.stopwatch;
  $('menuTimerSub').textContent = t.running ? msTime(t.remaining) : sw.running ? msTime(sw.elapsed) : '';
}

function updateMini() {
  const t = v6.timers.timer, sw = v6.timers.stopwatch;
  let text = '', icon = '◷';
  if (t.running) { text = msTime(t.remaining); icon = '倒计时'; }
  else if (sw.running) { text = msTime(sw.elapsed, true); icon = '秒表'; }
  const changed = text !== v6.miniText || icon !== v6.miniIcon;
  v6.miniText = text; v6.miniIcon = icon;
  state.statusMiniText = text;
  if (text) { $('statusMiniText').textContent = text; $('statusMiniIcon').textContent = icon; }
  if (changed && !isCardOpen()) applyView();
}

/* ---------------- hook registration ---------------- */
v6Hooks.onPaintMusic = paintMusicExtras;
v6Hooks.onHealthLabels = () => ({ media: '音乐', display: '显示', wechat: '微信', game: '游戏守卫', system: '系统', notifications: '通知' });
v6Hooks.onViewChange = (v) => {
  if (v !== 'toolCard') {
    v6.tool = '';
    setSystemPanelActive(false);
    syncTimerUiLoop();
  }
};
v6Hooks.doMenu = (act) => {
  if (act === 'more') { setView('menuFull'); return true; }
  if (act === 'back') { setView('menu'); return true; }
  const moduleFor = { system: 'system', monitor: 'monitor', clipboard: 'clipboard', weather: 'weather', notifications: 'notifications' };
  if (moduleFor[act] && !setting('modules.' + moduleFor[act], true)) { toast('该模块已在设置中停用'); return true; }
  if (act === 'music') {
    if (state.music.ok && (state.music.title || state.music.playing)) { openCard('musicCard'); return true; }
    toast('未检测到播放器');
    closeCard();
    return true;
  }
  if (['system', 'monitor', 'timer', 'clipboard', 'weather', 'notifications', 'game', 'screenshot', 'todo', 'settings', 'clockStyle'].includes(act)) {
    openTool(act);
    return true;
  }
  return false;
};

/* ---------------- DOM events ---------------- */
$('toolBack').addEventListener('click', e => { e.stopPropagation(); backToMenu(); });
$('toolClose').addEventListener('click', e => { e.stopPropagation(); closeCard(); });
$('cToolCard').addEventListener('pointerdown', e => e.stopPropagation());
$('cToolCard').addEventListener('click', e => e.stopPropagation());

$('toolBody').addEventListener('click', async e => {
  const b = e.target.closest('[data-v6]'); if (!b) return;
  e.stopPropagation();
  const a = b.dataset.v6, value = b.dataset.value, id = b.dataset.id;
  if (a === 'clock-style') patchSetting('appearance.clockStyle', value);
  else if (a === 'sys-mute') api.toolCmd({ c: 'system', a: 'mute', v: !(v6.system && v6.system.muted) });
  else if (a === 'radio') api.toolCmd({ c: 'system', a: 'radio', kind: b.dataset.kind, v: !radioState(b.dataset.kind) });
  else if (a === 'night') api.toolCmd({ c: 'system', a: 'night' });
  else if (a === 'power') api.toolCmd({ c: 'system', a: 'power', v: value });
  else if (a === 'timer-start') api.toolCmd({ c: 'timer', a: 'start', ms: Math.max(0.1, Number($('timerMinutes').value) || 25) * 60000 });
  else if (a === 'timer-preset') api.toolCmd({ c: 'timer', a: 'start', ms: Number(value) * 60000 });
  else if (a === 'timer-pause') api.toolCmd({ c: 'timer', a: v6.timers.timer.running ? 'pause' : 'resume' });
  else if (a === 'timer-repeat') api.toolCmd({ c: 'timer', a: 'repeat' });
  else if (a === 'timer-cancel') api.toolCmd({ c: 'timer', a: 'cancel' });
  else if (a === 'sw-start') api.toolCmd({ c: 'stopwatch', a: v6.timers.stopwatch.running ? 'pause' : 'start' });
  else if (a === 'sw-lap') api.toolCmd({ c: 'stopwatch', a: 'lap' });
  else if (a === 'sw-reset') api.toolCmd({ c: 'stopwatch', a: 'reset' });
  else if (a.startsWith('clip-')) api.toolCmd({ c: 'clipboard', a: a.slice(5), id });
  else if (a === 'weather-refresh') { b.disabled = true; await api.toolInvoke({ c: 'weather-refresh' }); b.disabled = false; }
  else if (a === 'notice-clear') api.toolCmd({ c: 'notice-clear' });
  else if (a === 'notice-open') { api.wechatCmd({ open: b.dataset.chat }); closeCard(); }
  else if (a === 'game-mode') api.toolCmd({ c: 'game', a: 'mode', value });
  else if (a === 'game-scan') { api.toolCmd({ c: 'game', a: 'scan' }); toast('正在扫描本机游戏…'); setTimeout(refreshScanInfo, 5000); }
  else if (a === 'game-add-root') { api.toolCmd({ c: 'game', a: 'addRoot', value: $('gameRoot').value.trim() }); }
  else if (a === 'game-add-name') { api.toolCmd({ c: 'game', a: 'addName', value: $('gameName').value.trim() }); }
  else if (a === 'game-del-root') api.toolCmd({ c: 'game', a: 'removeRoot', value });
  else if (a === 'game-del-name') api.toolCmd({ c: 'game', a: 'removeName', value });
  else if (a === 'shot') { const r = await api.toolInvoke({ c: 'screenshot', mode: b.dataset.mode }); toast(r && (r.message || r.error) || '操作完成'); }
  else if (a === 'todo-add') { const due = $('todoDue').value ? new Date($('todoDue').value).getTime() : 0; api.toolCmd({ c: 'todo', a: 'add', text: $('todoText').value, due }); }
  else if (a === 'todo-delete') api.toolCmd({ c: 'todo', a: 'delete', id });
  else if (a === 'todo-clear') api.toolCmd({ c: 'todo', a: 'clearDone' });
  else if (a === 'clear-art') { api.toolCmd({ c: 'clear-art' }); toast('封面缓存已清理'); }
  else if (a === 'clear-lyrics') { api.toolCmd({ c: 'clear-lyrics' }); toast('歌词缓存已清理'); }
  else if (a.startsWith('settings-')) { const r = await api.toolInvoke({ c: a }); if (r && r.error) toast(r.error); else if (r && r.ok) toast('操作完成'); }
});
$('toolBody').addEventListener('input', e => {
  const el = e.target;
  if (el.id === 'sysVolume') { $('sysVolumeText').textContent = el.value + '%'; api.toolCmd({ c: 'system', a: 'volume', v: Number(el.value) / 100 }); }
  else if (el.id === 'sysBrightness') api.toolCmd({ c: 'system', a: 'brightness', v: Number(el.value) });
});
$('toolBody').addEventListener('change', e => {
  const el = e.target;
  if (el.dataset.setting) {
    let v = el.type === 'checkbox' ? el.checked : el.value;
    if (el.type === 'number' || el.dataset.setting === 'appearance.animationScale') v = Number(v);
    if (el.dataset.setting === 'notifications.durationSeconds') { patchSetting('notifications.duration', Math.max(1, Math.min(60, v)) * 1000); return; }
    patchSetting(el.dataset.setting, v);
  }
  else if (el.dataset.settingList) patchSetting(el.dataset.settingList, el.value.split(/[,，]/).map(x => x.trim()).filter(Boolean));
  else if (el.hasAttribute('data-game-fullscreen')) api.toolCmd({ c: 'game', a: 'fullscreen', value: el.checked });
  else if (el.dataset.todo) api.toolCmd({ c: 'todo', a: 'toggle', id: el.dataset.todo });
});
$('toolBody').addEventListener('pointerdown', e => {
  if (e.target && e.target.id === 'sysVolume') v6.volDrag = true;
});
window.addEventListener('pointerup', () => { v6.volDrag = false; });

for (const id of ['mcSession', 'mcShuffle', 'mcRepeat', 'mcMute', 'mcLyrics']) {
  $(id).addEventListener('pointerdown', e => e.stopPropagation());
  $(id).addEventListener('click', e => e.stopPropagation());
}
$('mcSession').addEventListener('click', () => {
  const list = state.music.sessions || [];
  if (list.length < 2) return;
  const i = Math.max(0, list.findIndex(s => s.appId === state.music.appId));
  api.mediaCmd({ c: 'session', v: list[(i + 1) % list.length].appId });
});
$('mcShuffle').addEventListener('click', () => api.mediaCmd({ c: 'shuffle', v: !state.music.shuffle }));
$('mcRepeat').addEventListener('click', () => {
  const next = state.music.repeat === 'List' ? 'Track' : state.music.repeat === 'Track' ? 'None' : 'List';
  api.mediaCmd({ c: 'repeat', v: next });
});
$('mcMute').addEventListener('click', () => api.mediaCmd({ c: 'mute', v: !state.music.muted }));
$('mcLyrics').addEventListener('click', () => {
  if (!state.lyricsEnabled) {
    patchSetting('music.showLyrics', true);
    state.manualClock = false;
    state.main = 'music';
    toast('已开启主岛实时歌词');
  } else if (state.manualClock) {
    state.manualClock = false;
    state.main = 'music';
    toast('已切回实时歌词');
  } else {
    state.manualClock = true;
    state.main = 'clock';
    toast('主岛已切换显示时间');
  }
  paintMusicExtras();
});
$('mcLyrics').addEventListener('contextmenu', e => {
  e.preventDefault();
  e.stopPropagation();
  api.toolCmd({ c: 'lyrics', query: `${state.music.title || ''} ${state.music.artist || ''}` });
});

/* ---------------- IPC listeners ---------------- */
api.on('v6-state', p => {
  if (!p) return;
  v6.settings = p.settings || v6.settings;
  v6.clipboard = p.clipboard || [];
  v6.todos = p.todos || [];
  v6.notices = p.notifications || [];
  v6.weather = p.weather || v6.weather;
  if (p.timers) v6.timers = p.timers;
  applyClockStyle();
  applyLyricsSetting();
  updateSummaries();
  applyMotion();
  updateMini();
  const preferredView = setting('appearance.defaultView', 'clock');
  if (v6.defaultView !== preferredView) {
    v6.defaultView = preferredView;
    if (preferredView === 'music' && state.music.title) { state.main = 'music'; state.secondary = 'music'; }
    else if (!state.music.playing || !state.lyricsEnabled) { state.main = 'clock'; state.secondary = state.music.playing ? 'music' : null; }
    if (!isCardOpen()) applyView();
  }
  if (v6.tool) renderTool();
  syncTimerUiLoop();
});
api.on('settings', s => { v6.settings = s; applyClockStyle(); applyLyricsSetting(); updateSummaries(); applyMotion(); });
api.on('v6-clipboard', items => { v6.clipboard = items || []; updateSummaries(); if (v6.tool === 'clipboard') renderClipboard(); });
api.on('v6-history', items => { v6.notices = items || []; updateSummaries(); if (v6.tool === 'notifications') renderNotices(); });
api.on('v6-timer', t => {
  v6.timers = t || v6.timers;
  const tb = $('timerBig'); if (tb) tb.textContent = msTime(v6.timers.timer.remaining);
  const sb = $('swBig'); if (sb) sb.textContent = msTime(v6.timers.stopwatch.elapsed, true);
  updateSummaries();
  updateMini();
  syncTimerUiLoop();
});
api.on('system', s => {
  v6.system = s;
  if (v6.tool === 'system' && !state.holding && !v6.volDrag) renderSystem();
  else if (v6.tool === 'monitor') renderMonitor();
});
api.on('system-action', m => { if (m && m.msg) toast(m.msg); });
api.on('weather', w => { v6.weather = w; updateSummaries(); if (v6.tool === 'weather') renderWeather(); });
api.on('art-cleared', () => { state.music.art = null; state.pendingArt = null; paintMusic(); });
api.on('media', m => {
  clearTimeout(v6.musicCollapseTimer);
  const delay = Number(setting('music.autoCollapseSeconds', 0));
  if (!m.playing && delay > 0 && state.view === 'musicCard') {
    v6.musicCollapseTimer = setTimeout(() => { if (!state.music.playing && state.view === 'musicCard') closeCard(); }, delay * 1000);
  }
});
api.on('game', g => {
  if (g.autoHidden) { if (!state.hidden) { v6.gameHidden = true; hideIsland(); } }
  else if (v6.gameHidden) { v6.gameHidden = false; reviveIsland(); }
  if (g.trigger) { state.health.game = { status: 'ok', message: '最近触发：' + g.trigger }; paintHealth(); }
});
api.on('v6-notif', n => {
  const mergeMs = Number(setting('notifications.mergeWindow', 2500));
  v6.noticeBurst = v6.noticeBurst.filter(x => Date.now() - x.ts < mergeMs);
  v6.noticeBurst.push(n);
  const same = v6.noticeBurst.filter(x => x.app === n.app);
  const chats = [...new Set(same.map(x => x.chat).filter(Boolean))];
  state.notifChat = n.chat || null;
  paintNoticeIcon(n);
  const who = n.chat ? (n.type === 'wechat' ? '微信 · ' + n.chat : n.chat) : n.app;
  $('ntApp').textContent = same.length > 1
    ? `${who} · ${chats.length > 1 ? chats.length + ' 个会话 · ' : ''}${same.length} 条新消息`
    : who;
  $('ntText').textContent = n.body || n.title || '[新通知]';
  $('ntTime').textContent = dayTime(n.ts);
  openCard('notifCard');
  clearTimeout(state.notifTimer);
  const duration = n.important ? Math.max(10000, Number(setting('notifications.duration', 5200))) : Number(setting('notifications.duration', 5200));
  state.notifTimer = setTimeout(() => { state.notifTimer = null; if (currentView() === 'notifCard') closeCard(); }, Math.max(1000, duration));
});

let lastCursorSent = 0;
window.addEventListener('mousemove', e => {
  const now = performance.now();
  if (now - lastCursorSent > 24) {
    lastCursorSent = now;
    api.cursorMove({ x: e.clientX, y: e.clientY });
  }
}, true);

applyClockStyle();
updateSummaries();
