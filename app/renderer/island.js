'use strict';
const $ = (id) => document.getElementById(id);
const api = window.island || createMock();

/* Browser preview bridge (used when the renderer is opened outside Electron). */
function createMock() {
  const subs = {};
  const emit = (ch, p) => (subs[ch] || []).forEach((fn) => fn(p));
  const mock = {
    setHit() {},
    hide(r) { mock.lastHide = r; },
    hitRect(r) { mock.lastHitRect = r; },
    mediaCmd(o) { mock.lastMediaCmd = o; },
    displayCmd(o) { mock.lastDisplayCmd = o; },
    wechatCmd(o) { mock.lastWechatCmd = o; },
    quit() { mock.quitCalled = true; },
    recenter() {},
    log() {},
    on(ch, cb) { (subs[ch] = subs[ch] || []).push(cb); },
    __emit: emit,
  };
  window.__mock = mock;
  return mock;
}

const islandEl = $('island');
const dot = $('dot');
const row = $('row');

const GEO = {
  clock: { w: 96, h: 32, r: 16 },
  lamps: { w: 118, h: 32, r: 16 },
  musicMini: { w: 178, h: 32, r: 16 },
  menu: { w: 206, h: 186, r: 26 },
  menuFull: { w: 216, h: 336, r: 26 },
  musicCard: { w: 340, h: 172, r: 30 },
  displayCard: { w: 340, h: 178, r: 30 },
  notifCard: { w: 340, h: 74, r: 24 },
};

/* 拖拽隐藏：超过 HIDE_START 开始上下收缩淡出，到达 HIDE_FULL 完全隐藏 */
const HIDE_START = 90;
const HIDE_FULL = 170;

const state = {
  view: 'clock',      // clock | lamps | musicMini | menu | musicCard | displayCard | notifCard
  main: 'clock',      // clock | music
  secondary: null,    // null | 'music' | 'clock'
  dsh: 'idle',
  music: { ok: false, playing: false, status: 'none', title: '', artist: '', album: '', pos: 0, dur: 0, vol: 0.3, art: null },
  display: { mode: 'extend', displays: [], ready: false },
  drag: { down: false, moved: false, startX: 0, x: 0, springX: 0, vx: 0, active: false, dir: 0 },
  hidden: false,   // 拖到边缘后完全隐藏
  phase: 'idle',   // 'idle' | 'reveal'（水滴式出现阶段）
  sentHide: false, // 隐藏后是否已把原位矩形交给主进程做悬停唤醒
  seeking: false,
  holding: false, // 指针按下→抬起期间锁住窗口交互（穿透锁）
  notifTimer: null,
  notifChat: null, // notifCard 对应的微信会话（点击卡片打开它）
  cardTimer: null,
  health: {},
  pendingArt: null,
};

const S = {
  w: newSpring(96, 330, 30),
  h: newSpring(32, 330, 30),
  r: newSpring(16, 330, 30),
  stage: newSpring(1, 220, 26),
};

function newSpring(v, k, d) { return { x: v, v: 0, k, d }; }
function stepSpring(s, target, dt) {
  const a = -s.k * (s.x - target) - s.d * s.v;
  s.v += a * dt;
  s.x += s.v * dt;
  if (Math.abs(s.x - target) < 0.02 && Math.abs(s.v) < 0.02) { s.x = target; s.v = 0; }
  return s.x;
}

/* 水滴式出现曲线：从中心快速放大，轻微超过 1 后回落稳定 */
function droplet(t) {
  if (t <= 0) return 0;
  if (t >= 1) return 1;
  const c1 = 1.2;
  const c3 = c1 + 1;
  const u = t - 1;
  return 1 + c3 * u * u * u + c1 * u * u;
}

/* ---------------- geometry ---------------- */
function baseView() {
  if (state.main === 'music') return 'musicMini';
  return state.dsh === 'idle' ? 'clock' : 'lamps';
}
function currentView() {
  if (state.view === 'menu' || state.view === 'menuFull' || state.view === 'musicCard' ||
      state.view === 'displayCard' || state.view === 'notifCard') return state.view;
  return baseView();
}

function applyView() {
  const v = currentView();
  islandEl.dataset.view = v;
  const g = GEO[v] || GEO.clock;
  const motion = window.__motionScale == null ? 1 : window.__motionScale;
  // dot visibility
  const showDot = state.secondary && !isCardOpen();
  const prevView = lastAppliedView;
  if (v !== lastAppliedView) {
    lastAppliedView = v;
    // 弹簧参数只在视图真的变了的时候重置。以前每次 applyView 都重置，
    // 收起动画途中来一次重复的关卡片（侧车会重放全局点击）就会把快弹
    // 打回慢弹，看起来就是主岛抖 1-3 下。
    S.w.k = motion === 0 ? 100000 : 330 * motion; S.w.d = motion === 0 ? 600 : 30 * Math.sqrt(motion);
    S.h.k = motion === 0 ? 100000 : 330 * motion; S.h.d = motion === 0 ? 600 : 30 * Math.sqrt(motion);
    S.r.k = motion === 0 ? 100000 : 330 * motion; S.r.d = motion === 0 ? 600 : 30 * Math.sqrt(motion);
    // 音乐卡片自己带淡入，不要再套换形遮罩（否则会露出「空卡片」）。
    const nextG = GEO[v] || GEO.clock;
    const prevG = GEO[prevView] || GEO.clock;
    const growing = nextG.w * nextG.h >= prevG.w * prevG.h;
    if (v !== 'musicCard' && prevView !== 'musicCard') islandEl.classList.add('morphing');
    // 收起时不做换形遮罩，直接瞬时切换内容：让新内容被收缩的岛体"裹"进去，
    // 避免先出现一整块空白黑矩形再缩小（那一下就是用户说的抽动）。
    if (!growing) {
      islandEl.classList.remove('morphing');
      islandEl.classList.add('instant');
      clearTimeout(instantTimer);
      instantTimer = setTimeout(() => islandEl.classList.remove('instant'), 320);
      S.w.k = S.h.k = S.r.k = 600 * (motion || 1);
      S.w.d = S.h.d = S.r.d = 40;
      clearTimeout(closeBurstTimer);
      closeBurstTimer = setTimeout(() => {
        S.w.k = S.h.k = S.r.k = 330 * (window.__motionScale == null ? 1 : window.__motionScale);
        S.w.d = S.h.d = S.r.d = 30 * Math.sqrt(window.__motionScale == null ? 1 : window.__motionScale);
      }, 560);
    }
    if (v === 'musicCard' || prevView === 'musicCard') {
      // 动态模糊：点击瞬间整岛模糊，随卡片展开逐步减弱到 0（完全展开前消失），
      // 不再用 460ms 后"啪"一下清掉。
      clearTimeout(morphBlurTimer);
      islandEl.style.transition = 'none';
      islandEl.style.filter = 'blur(1.2px)';
      void islandEl.offsetWidth;
      islandEl.style.transition = 'box-shadow .3s ease, filter .42s ease-out';
      islandEl.style.filter = 'blur(0px)';
      morphBlurTimer = setTimeout(() => { islandEl.style.filter = ''; islandEl.style.transition = ''; }, 520);
    }
    clearTimeout(morphTimer);
    morphTimer = setTimeout(() => islandEl.classList.remove('morphing'), growing ? 150 : 80);
  }
  // 窗口尺寸固定不变：不再随岛体缩放调整窗口，根除窗口重设大小时
  // 「一两帧内容不居中」的抖动，也让拖动有足够空间不被裁切。
  dot.classList.toggle('show', !!showDot);
  dot.classList.toggle('left', state.secondary === 'clock');
  paintDot();
  paintHealth();
  positionHealthDot();
  reportHitRect();
  invalidate();
}

function isCardOpen() {
  return state.view === 'menu' || state.view === 'menuFull' || state.view === 'musicCard' ||
         state.view === 'displayCard' || state.view === 'notifCard';
}

function setView(v) {
  state.view = v;
  applyView();
}

/* ---------------- frame loop ---------------- */
let lastT = performance.now();
let lastFrameAt = 0;
let lastBoxKey = '';
let lastRect = { x: 0, y: 0, w: 0, h: 0 };
let lastAppliedView = '';
let morphTimer = 0;
let morphBlurTimer = 0;
let closeBurstTimer = 0;
let instantTimer = 0;
let lastHitFrame = 0;
let rafId = 0;

/* V5.1：静止时不保留 60fps 的空转 rAF。状态变化/拖拽/弹簧动画调用
   invalidate()，弹簧停稳后自动停帧；音乐进度由下面的 250ms 低频计时器推进。 */
function invalidate() {
  if (rafId) return;
  lastT = performance.now();
  rafId = requestAnimationFrame(frame);
}
function springActive(s, target) {
  return Math.abs(s.x - target) > 0.02 || Math.abs(s.v) > 0.02;
}

function frame(now) {
  rafId = 0;
  // 240Hz 屏上 rAF 会以 240fps 跑，弹簧动画按 60fps 算完全够用；
  // 限一下帧率，点开/收起时的 CPU 峰值能降一大截。
  if (now - lastFrameAt < 15) { rafId = requestAnimationFrame(frame); return; }
  const step = Math.min(0.05, Math.max(0.001, (now - lastT) / 1000));
  lastFrameAt = now;
  const dt = step;
  lastT = now;


  const g = GEO[currentView()] || GEO.clock;
  const w = stepSpring(S.w, g.w, dt);
  const h = stepSpring(S.h, g.h, dt);
  const r = stepSpring(S.r, g.r, dt);
  islandEl.style.width = w.toFixed(2) + 'px';
  islandEl.style.height = h.toFixed(2) + 'px';
  islandEl.style.borderRadius = r.toFixed(2) + 'px';

  // 开卡/收卡动画期间实时同步命中矩形：否则只靠 250ms 定时器，卡片展开的头 250ms
  // 命中区还是小岛大小，这时去拖音量条会被当成点透吞掉（= "音量没反应"）。
  if ((Math.abs(w - g.w) > 1 || Math.abs(h - g.h) > 1) && now - lastHitFrame > 40) {
    lastHitFrame = now;
    reportHitRect();
  }

  // drag follow
  const targetX = state.drag.active ? state.drag.dx : 0;
  if (!state.drag.active) {
    const a = -180 * (state.drag.springX - targetX) - 26 * state.drag.vx;
    state.drag.vx += a * dt;
    state.drag.springX += state.drag.vx * dt;
    if (Math.abs(state.drag.springX) < 0.1) { state.drag.springX = 0; state.drag.vx = 0; }
  } else {
    state.drag.springX = state.drag.dx;
  }

  // 可见度：拖动中按距离收缩，松手后向 0（隐藏）或 1（恢复）弹去
  const stageTarget = state.drag.active
    ? 1 - Math.max(0, Math.min(1, (Math.abs(state.drag.dx) - HIDE_START) / (HIDE_FULL - HIDE_START)))
    : (state.hidden ? 0 : 1);
  const stage = stepSpring(S.stage, stageTarget, dt);

  // 黑岛永远钉在窗口正中：小圆占 32 + 间距 7 = 39px，
  // 小圆在左/右时用固定反向补偿抵消行内布局差，大小两岛黑体严格居中对齐
  const dotLeft = dot.classList.contains('left');
  const baseX = dotLeft ? -19.5 : 19.5;
  const rowW = row.offsetWidth;
  const islandW = Math.max(1, rowW - 39);
  const islandL = dotLeft ? 39 : 0;

  // 隐藏 = 朝拖拽方向那一侧先收缩 + 淡出；出现 = 从岛体中心水滴式放大
  let sx = 1;
  let sy = 1;
  let op = 1;
  let origin = '50% 50%';
  if (state.phase === 'reveal') {
    const s = droplet(stage);
    sx = s;
    sy = s;
    op = Math.min(1, stage * 1.2);
    origin = (islandL + islandW / 2).toFixed(1) + 'px 50%';
    if (stage > 0.999) state.phase = 'idle';
  } else {
    const compress = Math.max(0, 1 - stage);
    // 缩放原点钉在岛体后缘：靠近消失区域的一侧先压扁，另一侧跟随
    sx = Math.max(0.08, 1 - 0.92 * compress);
    sy = Math.max(0.22, 1 - 0.60 * compress);
    op = Math.min(1, stage);
    if (compress > 0.01) {
      let dir = 0;
      if (state.drag.active) dir = state.drag.dx < 0 ? -1 : 1;
      else if (!state.hidden && state.drag.dir !== 0) dir = state.drag.dir;
      if (dir !== 0) origin = (dir > 0 ? islandL : islandL + islandW).toFixed(1) + 'px 50%';
    }
    if (stage > 0.999) state.drag.dir = 0;
  }
  row.style.transformOrigin = origin;
  row.style.transform = `translateX(${(baseX + state.drag.springX).toFixed(2)}px) scale(${sx.toFixed(4)}, ${sy.toFixed(4)})`;
  row.style.opacity = op.toFixed(4);

  // 隐藏时不拦截鼠标（点击穿透），并向主进程报告原位矩形用于「停留 1 秒唤醒」
  row.classList.toggle('inert', state.hidden && stage < 0.05);
  if (state.hidden && !state.sentHide && stage < 0.05) {
    state.sentHide = true;
    api.hide({ x: row.offsetLeft, y: row.offsetTop, w: row.offsetWidth, h: row.offsetHeight });
  }

  const targetStage = state.drag.active
    ? 1 - Math.max(0, Math.min(1, (Math.abs(state.drag.dx) - HIDE_START) / (HIDE_FULL - HIDE_START)))
    : (state.hidden ? 0 : 1);
  const dragMoving = state.drag.active || Math.abs(state.drag.springX - targetX) > 0.1 || Math.abs(state.drag.vx) > 0.1;
  if (springActive(S.w, g.w) || springActive(S.h, g.h) || springActive(S.r, g.r) ||
      springActive(S.stage, targetStage) || dragMoving) invalidate();
}

/* ---------------- painting ---------------- */
function fmt(s) {
  s = Math.max(0, Math.round(s || 0));
  const m = Math.floor(s / 60);
  const ss = String(s % 60).padStart(2, '0');
  return `${m}:${ss}`;
}
let lastPosPaint = 0;
function paintProgress() {
  const m = state.music;
  const ratio = m.dur > 0 ? Math.min(1, m.pos / m.dur) : 0;
  $('mcFill').style.width = (ratio * 100).toFixed(2) + '%';
  $('mcKnob').style.left = (ratio * 100).toFixed(2) + '%';
  const now = performance.now();
  if (now - lastPosPaint > 200) {
    lastPosPaint = now;
    $('mcPos').textContent = fmt(m.pos);
    $('mcDur').textContent = fmt(m.dur);
  }
}

function applyPendingArt() {
  const a = state.pendingArt;
  const m = state.music;
  if (!a || !a.data || !m.title || a.title !== m.title) return false;
  if (a.artist && m.artist && a.artist !== m.artist) return false;
  if (a.album && m.album && a.album !== m.album) return false;
  m.art = a.data;
  return true;
}

function paintMusic() {
  const m = state.music;
  islandEl.classList.toggle('playing', !!m.playing);
  $('miniTitle').textContent = m.title || '未在播放';
  $('mcTitle').textContent = m.title || '未在播放';
  $('mcArtist').textContent = m.artist || (m.ok ? '' : '未检测到播放器');
  $('mcPlay').textContent = m.playing ? '❚❚' : '▶';
  const img = $('mcArtImg');
  const artBox = $('mcArt');
  if (m.art) { img.src = m.art; img.classList.add('on'); artBox.classList.remove('ph'); }
  else { img.classList.remove('on'); artBox.classList.add('ph'); artBox.setAttribute('data-letter', (m.title || '♪').trim().charAt(0).toUpperCase()); }
  $('volFill').style.width = Math.round((m.vol || 0) * 100) + '%';
  $('volKnob').style.left = Math.round((m.vol || 0) * 100) + '%';
  paintDot();
  paintProgress();
  $('menuMusicSub').textContent = m.playing ? (m.title || '播放中') : (m.title ? '已暂停' : '未在播放');
}


function reportHitRect() {
  if (state.hidden) {
    try { api.hitRect({ x: 0, y: 0, w: 0, h: 0, hold: false }); } catch (e) {}
    return;
  }
  positionHealthDot();
  const ir = islandEl.getBoundingClientRect();
  let x = ir.left, y = ir.top, w = ir.width, h = ir.height;
  if (state.secondary && dot.classList.contains('show')) {
    const dr = dot.getBoundingClientRect();
    const right = Math.max(x + w, dr.right);
    const bottom = Math.max(y + h, dr.bottom);
    x = Math.min(x, dr.left);
    y = Math.min(y, dr.top);
    w = right - x;
    h = bottom - y;
  }
  lastRect = { x: x - 6, y: y - 6, w: w + 12, h: h + 12, hold: state.holding };
  try { api.hitRect(lastRect); } catch (e) {}
}

function paintDot() {
  const m = state.music;
  if (state.secondary === 'clock') {
    dot.classList.remove('art');
    dot.classList.add('letter', 'hour');
    const h = new Date().getHours();
    $('dotInner').textContent = String(h).padStart(2, '0');
    return;
  }
  if (state.secondary === 'music') {
    dot.classList.remove('hour'); // 音乐小圆不要沿用时间小圆的小字号
    const img = $('dotArt');
    if (m.art) {
      img.src = m.art;
      dot.classList.add('art');
      dot.classList.remove('letter');
      return;
    }
    dot.classList.remove('art');
    const ch = (m.title || '').trim().charAt(0);
    if (ch) { dot.classList.add('letter'); $('dotInner').textContent = ch.toUpperCase(); }
    else { dot.classList.remove('letter'); $('dotInner').textContent = '♪'; }
  }
}
function paintDsh() {
  islandEl.classList.toggle('running', state.dsh !== 'idle');
  const map = { fail: 0, wait: 1, run: 2 };
  document.querySelectorAll('.lamp').forEach((el, i) => {
    el.classList.toggle('active', state.dsh !== 'idle' && map[state.dsh] === i);
  });
}

/* 状态指示灯落在音乐小圆的位置：小圆不在时占小圆的位置，小圆在时往右让开 */
function positionHealthDot() {
  const ind = $('healthDot');
  if (!ind) return;
  const dr = dot.getBoundingClientRect();
  const rr = row.getBoundingClientRect();
  if (!dr.width || !rr.width) return;
  let cx = dr.left - rr.left + dr.width / 2;
  const cy = dr.top - rr.top + dr.height / 2;
  if (dot.classList.contains('show')) cx += dr.width / 2 + 6;
  ind.style.left = cx.toFixed(1) + 'px';
  ind.style.top = cy.toFixed(1) + 'px';
}

function paintHealth() {
  const labels = { media: '音乐', display: '显示', wechat: '微信', game: '游戏守卫' };
  const entries = Object.keys(state.health).map((module) => Object.assign({ module }, state.health[module]));
  const issues = entries.filter((h) => h.status === 'warn' || h.status === 'error');
  const details = entries.map((h) => `${labels[h.module] || h.module}：${h.message || h.status}`).join('\n');
  const box = $('menuHealth');
  const indicator = $('healthDot');
  if (!box || !indicator) return;
  box.classList.toggle('warn', issues.some((h) => h.status === 'warn'));
  box.classList.toggle('error', issues.some((h) => h.status === 'error'));
  indicator.classList.toggle('show', issues.length > 0);
  indicator.classList.toggle('error', issues.some((h) => h.status === 'error'));
  if (issues.length) {
    box.textContent = `${issues.length} 项需检查：${issues.map((h) => labels[h.module] || h.module).join('、')}`;
  } else if (entries.length) {
    box.textContent = '后台运行正常';
  } else {
    box.textContent = '后台自检中…';
  }
  box.title = details || '正在等待后台模块首次上报';
  indicator.title = details;
}

function paintDisplay() {
  const d = state.display;
  const map = { internal: '仅主屏', clone: '复制', extend: '扩展', external: '仅外接' };
  $('menuDisplaySub').textContent = map[d.mode] || '扩展';
  document.querySelectorAll('.dc-btn').forEach((b) => {
    b.classList.toggle('sel', b.dataset.mode === d.mode);
  });
  const ext = (d.displays || []).find((x) => !x.primary && x.active);
  $('dcSub').textContent = ext ? `${ext.name || '外接显示器'} · ${ext.w}×${ext.h} @ ${Math.round(ext.hz || 0)}Hz` : '未检测到外接显示器';
}

/* ---------------- clock ---------------- */
let clockStr = '';
function paintClock() {
  const d = new Date();
  const s = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  if (s !== clockStr) { clockStr = s; $('clockText').textContent = s; }
}
setInterval(paintClock, 500);
setInterval(() => {
  const m = state.music;
  if (!document.hidden && m.playing && m.dur > 0 && !state.seeking) {
    m.pos = Math.min(m.dur, m.pos + 0.25);
    paintProgress();
  }
}, 250);
setInterval(reportHitRect, 250);
// 保险：卡片开着但内容被 morphing 遮罩困住时，1 秒内强制恢复
setInterval(() => {
  if (isCardOpen() && islandEl.classList.contains('morphing')) {
    if (!state.morphGuardAt) state.morphGuardAt = Date.now();
    else if (Date.now() - state.morphGuardAt > 900) { islandEl.classList.remove('morphing'); state.morphGuardAt = 0; }
  } else state.morphGuardAt = 0;
}, 300);
paintClock();

/* ---------------- interactions ---------------- */
let suppressClick = false;
let lastDownAt = 0;    // DOM 最近一次收到左键按下（捕获阶段，stopPropagation 之前）
let lastDownX = -1;
let lastDownY = -1;
let lastRecoverAt = 0;

/* 穿透锁（hold）：按下到抬起期间主进程保持窗口可点，否则 8ms 轮询会在
   拖拽中途把窗口切回穿透，音量条/进度条/岛体拖拽都会断。用捕获阶段监听，
   子元素（音量条、按钮）的 stopPropagation 挡不住它。 */
function setHold(v) {
  if (state.holding === v) return;
  state.holding = v;
  try { api.hitRect(Object.assign({}, lastRect, { hold: v })); } catch (e) {}
}
window.addEventListener('pointerdown', (e) => {
  if (e.button !== 0) return;
  lastDownAt = performance.now(); lastDownX = e.clientX; lastDownY = e.clientY;
  setHold(true);
}, true);
window.addEventListener('pointerup', (e) => { if (e.button === 0) setHold(false); }, true);
window.addEventListener('pointercancel', () => setHold(false), true);
window.addEventListener('blur', () => setHold(false));

window.addEventListener('pointerdown', (e) => {
  if (e.button !== 0) return;
  // 岛体拖拽只从黑色岛本体起始：小圆、透明区域、卡片内控件都不触发
  const t = e.target;
  if (!t || !t.closest || !t.closest('#island')) return;
  state.drag.down = true;
  state.drag.moved = false;
  state.drag.active = false;
  state.drag.startX = e.clientX;
  state.drag.dx = 0;
});

window.addEventListener('pointermove', (e) => {
  if (!state.drag.down) return;
  const dx = e.clientX - state.drag.startX;

  if (Math.abs(dx) > 6 && !state.drag.moved) {
    state.drag.moved = true;
    if (state.phase === 'reveal') state.phase = 'idle';
    // 岛体收缩时指针可能离开岛元素：捕获指针，拖动不中断
    try { islandEl.setPointerCapture(e.pointerId); } catch (_) {}
  }
  if (state.drag.moved) {
    state.drag.active = true;
    state.drag.dx = dx;
    invalidate();
  }
});

function releaseDrag() {
  if (!state.drag.down) return;
  const wasDrag = state.drag.moved && state.drag.active;
  const dx = state.drag.dx;
  const dir = dx < 0 ? -1 : 1;
  state.drag.down = false;
  state.drag.active = false;
  state.drag.dx = 0;
  if (!wasDrag) return;
  suppressClick = true;
  invalidate();
  const hideP = Math.max(0, Math.min(1, (Math.abs(dx) - HIDE_START) / (HIDE_FULL - HIDE_START)));
  if (hideP >= 1) { hideIsland(); return; } // 拖到足够远：收缩隐藏
  if (hideP > 0) { state.drag.dir = dir; return; } // 收缩途中松手：从拖拽侧弹回
  state.drag.dir = 0;
  if (dx < -55) { state.main = 'music'; state.secondary = 'clock'; }
  else if (dx > 55) { state.main = 'clock'; state.secondary = state.music.playing ? 'music' : null; }
  applyView();
}
window.addEventListener('pointerup', releaseDrag);
window.addEventListener('pointerleave', releaseDrag);
window.addEventListener('pointercancel', releaseDrag);

function handleIslandClick(t) {
  if (suppressClick) { suppressClick = false; return; }
  const menuRow = t && t.closest && t.closest('.menu-row');
  if ((currentView() === 'menu' || currentView() === 'menuFull') && menuRow) { doMenu(menuRow.dataset.act); return; }
  const dcb = t && t.closest && t.closest('.dc-btn');
  if (currentView() === 'displayCard' && dcb) { setDisplayMode(dcb.dataset.mode); return; }
  const mc = t && t.closest && t.closest('[data-mc]');
  if (currentView() === 'musicCard' && mc) { mediaAction(mc.dataset.mc); return; }
  if (currentView() === 'notifCard') {
    if (state.notifChat) api.wechatCmd({ open: state.notifChat });
    closeCard();
    return;
  }
  if (isCardOpen()) { closeCard(); return; }
  if (state.main === 'music') openCard('musicCard');
  else setView('menu');
}

function handleDotClick() {
  if (state.secondary === 'music') mergeIntoCard();
  else if (state.secondary === 'clock') slideSwap('clock', state.music.playing ? 'music' : null);
}

islandEl.addEventListener('click', (e) => {
  if (performance.now() - lastRecoverAt < 400) return; // 这次点击已由侧车回收处理过，别再执行一遍
  handleIslandClick(e.target);
});

dot.addEventListener('click', (e) => {
  e.stopPropagation();
  if (performance.now() - lastRecoverAt < 400) return;
  handleDotClick();
});

/* Click recovery: when the window was still click-through at the moment the user pressed
   (the cursor had just entered the island), the DOM never sees the press. The PowerShell
   sidecar reports every left press, so we replay it here and de-duplicate against the
   DOM pointerdown we already saw (lastDownAt covers stopPropagation controls too). */
api.on('global-click', ({ x, y }) => {
  const now = performance.now();
  if (lastDownAt && now - lastDownAt < 280 &&
      Math.abs(x - lastDownX) < 10 && Math.abs(y - lastDownY) < 10) return;
  const el = document.elementFromPoint(x, y);
  const inDot = el && el.closest && el.closest('#dot');
  const inIsland = el && el.closest && el.closest('#island');
  if (inDot) { lastRecoverAt = now; handleDotClick(); return; }
  if (inIsland) { lastRecoverAt = now; handleIslandClick(el); return; }
  if (isCardOpen()) closeCard();
});

/* ---------------- view helpers ---------------- */
let cmdId = 0;

function openCard(v) {
  if (state.hidden) return; // 隐藏态不弹卡片，唤醒后保持基础视图
  if (v === 'musicCard') paintMusic();
  state.view = v;
  applyView();
  if (state.notifTimer) { clearTimeout(state.notifTimer); state.notifTimer = null; }
}

function closeCard() {
  // 侧车会把每一次全局点击都重放过来，重复的"关闭"不能再次触发换形动画，
  // 否则收起途中被打断，表现为主岛来回抖。
  if (!isCardOpen()) return;
  const was = state.view;
  state.view = baseView();
  applyView();
  if (was === 'musicCard' && state.main === 'music' && !state.hidden) {
    splitFromCard();
  }
}

/* ---------------- merge / split ---------------- */
const MERGE_MS = 450;

/* 小圆和岛体都在同一个 #row 里。开卡时 #row 从 ~135px 变到 ~379px，居中布局会把
   小圆整体带着往左平移 ~120px —— 这就是"小圆飞走"。所以开卡/收卡都不做任何小圆
   位移动画：开卡瞬间直接隐藏，收卡淡入，只保留卡片自己的展开/收起动画。 */
function mergeIntoCard() {
  if (state.view === 'musicCard') return;
  dot.style.transition = 'none';
  dot.style.transform = '';
  dot.style.filter = '';
  dot.style.opacity = '0';
  dot.classList.remove('show');
  paintMusic();
  state.main = 'music';
  state.secondary = 'clock';
  state.view = 'musicCard';
  S.w.k = 165; S.w.d = 21; S.h.k = 165; S.h.d = 21; S.r.k = 165; S.r.d = 21;
  applyView();
  if (state.notifTimer) { clearTimeout(state.notifTimer); state.notifTimer = null; }
  setTimeout(() => {
    dot.style.transition = '';
    dot.style.opacity = '';
    islandEl.classList.remove('morphing');
    paintMusic();
    S.w.k = 330; S.w.d = 30; S.h.k = 330; S.h.d = 30; S.r.k = 330; S.r.d = 30;
  }, MERGE_MS + 40);
}

/* card -> dot: 卡片收起，小圆在自己的槽位淡入（不做抛飞，避免被 #row 平移带偏） */
function splitFromCard() {
  state.main = 'clock';
  state.secondary = state.music.playing ? 'music' : null;
  state.view = baseView();
  S.w.k = 165; S.w.d = 21; S.h.k = 165; S.h.d = 21; S.r.k = 165; S.r.d = 21;
  applyView();
  paintDot();
  setTimeout(() => {
    S.w.k = 330; S.w.d = 30; S.h.k = 330; S.h.d = 30; S.r.k = 330; S.r.d = 30;
  }, MERGE_MS + 40);
}

/* ---------------- slide swap ---------------- */
let swapBusy = false;
function slideSwap(nextMain, nextSecondary, done) {
  if (swapBusy) return;
  swapBusy = true;
  const rd = dot.getBoundingClientRect();
  state.main = nextMain;
  state.secondary = nextSecondary;
  applyView();
  const nd = dot.getBoundingClientRect();
  const ni = islandEl.getBoundingClientRect();
  // the circle is born out of / returns into the island's centre, then settles in its own slot
  if (dot.classList.contains('show') || nextSecondary) {
    const startX = (ni.left + ni.width / 2) - (nd.left + nd.width / 2);
    dot.style.transition = 'none';
    dot.style.transform = 'translateX(' + startX.toFixed(1) + 'px) scale(.62)';
    void dot.offsetWidth;
    dot.style.transition = 'transform .38s cubic-bezier(.22,1.25,.36,1)';
    dot.style.transform = '';
  }
  setTimeout(() => {
    dot.style.transition = '';
    dot.style.transform = '';
    swapBusy = false;
    if (done) done();
  }, 370);
}

/* ---------------- hide / revive ---------------- */
function hideIsland() {
  state.view = baseView();
  applyView();
  state.hidden = true;
  state.phase = 'idle';
  state.sentHide = false;
  state.drag.dir = 0;
  try { api.hitRect({ x: 0, y: 0, w: 0, h: 0, hold: false }); } catch (e) {}
}

api.on('revive', reviveIsland);

function reviveIsland() {
  if (!state.hidden) return;
  state.hidden = false;
  state.phase = 'reveal';
  reportHitRect();
  invalidate();
}

function mediaAction(a) {
  if (a === 'prev') api.mediaCmd({ c: 'prev' });
  else if (a === 'next') api.mediaCmd({ c: 'next' });
  else if (a === 'toggle') api.mediaCmd({ c: state.music.playing ? 'pause' : 'play' });
}

function setDisplayMode(mode) {
  api.displayCmd({ id: ++cmdId, c: 'setMode', mode });
  state.display.mode = mode;
  paintDisplay();
  setTimeout(closeCard, 600);
}

function doMenu(act) {
  if (act === 'music') {
    if (state.music.ok && (state.music.title || state.music.playing)) openCard('musicCard');
  } else if (act === 'display') {
    api.displayCmd({ id: ++cmdId, c: 'list' });
    openCard('displayCard');
    paintDisplay();
  } else if (act === 'recenter') {
    api.recenter();
    closeCard();
  } else if (act === 'quit') {
    api.quit();
  }
}
/* progress seek */
const progEl = $('mcProgress');
progEl.addEventListener('pointerdown', (e) => {
  e.stopPropagation();
  state.seeking = true;
  seekTo(e.clientX);
  progEl.setPointerCapture(e.pointerId);
});
progEl.addEventListener('pointermove', (e) => { if (state.seeking) seekTo(e.clientX); });
progEl.addEventListener('pointerup', (e) => {
  e.stopPropagation();
  if (state.seeking) {
    state.seeking = false;
    if (state.music.dur > 0) api.mediaCmd({ c: 'seek', v: state.music.pos });
  }
});
function seekTo(px) {
  const r = $('mcProgress').getBoundingClientRect();
  const ratio = Math.min(1, Math.max(0, (px - r.left) / r.width));
  state.music.pos = ratio * (state.music.dur || 0);
  paintProgress();
  $('mcPos').textContent = fmt(state.music.pos);
}

/* volume */
let volTimer = 0;
let volDragging = false;
const volEl = $('volTrack');
function volValueAt(px) {
  const r = volEl.getBoundingClientRect();
  return Math.min(1, Math.max(0, (px - r.left) / r.width));
}
function volApply(px, force) {
  const v = volValueAt(px);
  state.music.vol = v;
  $('volFill').style.width = Math.round(v * 100) + '%';
  $('volKnob').style.left = (v * 100).toFixed(2) + '%';
  const now = performance.now();
  if (force || now - volTimer > 25) { volTimer = now; api.mediaCmd({ c: 'vol', v }); }
}
volEl.addEventListener('pointerdown', (e) => {
  e.stopPropagation();
  volDragging = true;
  try { volEl.setPointerCapture(e.pointerId); } catch (_) {}
  api.log('VOL down x=' + Math.round(e.clientX));
  volApply(e.clientX, true);
});
/* 拖动跟踪放在 window 上：即使 setPointerCapture 失败、或指针滑出那条 84px 的小条，
   也能继续跟手（原来只监听 volEl 的 pointermove，滑出去就断了）。 */
window.addEventListener('pointermove', (e) => { if (volDragging) volApply(e.clientX, false); });
window.addEventListener('pointerup', (e) => {
  if (!volDragging) return;
  volDragging = false;
  api.log('VOL up v=' + volValueAt(e.clientX).toFixed(3));
  volApply(e.clientX, true); // 松手无条件补发最终值
});
window.addEventListener('pointercancel', () => { volDragging = false; });

/* button clicks must not bubble to island handler */
document.querySelectorAll('.mc-btn').forEach((b) => {
  b.addEventListener('pointerdown', (e) => e.stopPropagation());
  b.addEventListener('click', (e) => { e.stopPropagation(); mediaAction(b.dataset.mc); });
});
$('mcProgress').addEventListener('click', (e) => e.stopPropagation());
$('volTrack').addEventListener('click', (e) => e.stopPropagation());

/* click outside window：上面 elementFromPoint 处理器已覆盖，此处原 hitTest 死代码删除 */

/* ---------------- ipc data ---------------- */
api.on('media', (m) => {
  const prevPlaying = state.music.playing;
  const prevTrack = `${state.music.title || ''}|${state.music.artist || ''}|${state.music.album || ''}`;
  const nextTrack = `${m.title || ''}|${m.artist || ''}|${m.album || ''}`;
  const trackChanged = prevTrack !== nextTrack;
  state.music = Object.assign(state.music, {
    ok: !!m.ok,
    playing: !!m.playing,
    status: m.status || 'none',
    title: m.title || '',
    artist: m.artist || '',
    album: m.album || '',
    pos: typeof m.pos === 'number' ? m.pos : state.music.pos,
    dur: typeof m.dur === 'number' ? m.dur : state.music.dur,
    vol: typeof m.vol === 'number' && m.vol >= 0 ? m.vol : state.music.vol,
  });
  // 切歌时先清掉上一首封面；新封面稍后经 art 事件补回，避免封面错配。
  if (trackChanged) state.music.art = m.art || null;
  else if (m.art) state.music.art = m.art;
  applyPendingArt();

  // 隐藏时音乐开始播放：自动水滴弹出
  if (m.playing && !prevPlaying && state.hidden) reviveIsland();

  // auto secondary dot
  if (state.music.playing && !state.secondary && state.main === 'clock') state.secondary = 'music';
  if (!state.music.playing && state.secondary === 'music') state.secondary = null;
  if (state.main === 'music' && !state.music.playing && !state.music.title) {
    state.main = 'clock'; state.secondary = null;
  }
  paintMusic();
  if (currentView() === 'musicMini' || state.view === 'musicCard') return;
  applyView();
});

api.on('dsh', (msg) => {
  state.dsh = msg.state || 'idle';
  paintDsh();
  if (!isCardOpen()) applyView();
});

api.on('display', (msg) => {
  if (msg.t === 'ready' || msg.t === 'change' || msg.t === 'list') {
    const prevMode = state.display.mode;
    const prevCount = state.display.displays.length;
    if (msg.mode) state.display.mode = msg.mode;
    if (Array.isArray(msg.displays)) state.display.displays = msg.displays;
    paintDisplay();
    if (msg.t === 'change' && state.display.ready) {
      const countNow = state.display.displays.length;
      if (state.display.mode !== prevMode || countNow !== prevCount) {
        openCard('displayCard');
        if (state.notifTimer) { clearTimeout(state.notifTimer); state.notifTimer = null; }
      }
    }
    state.display.ready = true;
  } else if (msg.t === 'setMode') {
    if (msg.ok && msg.mode) { state.display.mode = msg.mode; paintDisplay(); }
  }
});

api.on('art', (a) => {
  if (!a || !a.data) return;
  state.pendingArt = { title: (a.title || '').trim(), artist: (a.artist || '').trim(), album: (a.album || '').trim(), data: a.data };
  if (!applyPendingArt()) return;
  paintMusic();
  paintDot();
});

function showNotifCard(n) {
  if (!n) return;
  const chat = String(n.chat || '').trim();
  let text = String(n.body || n.title || '').replace(/\s+/g, ' ').trim();
  if (!text) text = '[新消息]';
  if (/\[(图片|image)\]/i.test(text)) text = '[图片]';
  else if (/\[(语音|voice|audio)\]/i.test(text)) text = '[语音]';
  state.notifChat = chat || null;
  // 隐私：调试日志不记录会话名或消息正文。
  $('ntText').textContent = text;
  $('ntApp').textContent = chat ? '微信 · ' + chat : '微信';
  const t = new Date();
  $('ntTime').textContent = `${String(t.getHours()).padStart(2, '0')}:${String(t.getMinutes()).padStart(2, '0')}`;
  openCard('notifCard');
  if (state.notifTimer) clearTimeout(state.notifTimer);
  state.notifTimer = setTimeout(() => { state.notifTimer = null; if (currentView() === 'notifCard') closeCard(); }, 5200);
}

/* 指针停在通知卡片上时不自动收（方便看消息） */
islandEl.addEventListener('pointerenter', () => {
  if (currentView() === 'notifCard' && state.notifTimer) { clearTimeout(state.notifTimer); state.notifTimer = null; }
});
islandEl.addEventListener('pointerleave', () => {
  if (currentView() === 'notifCard' && !state.notifTimer) {
    state.notifTimer = setTimeout(() => { state.notifTimer = null; if (currentView() === 'notifCard') closeCard(); }, 1600);
  }
});


api.on('health', (h) => {
  if (!h || !h.module) return;
  state.health[h.module] = { status: h.status || 'ok', message: h.message || '' };
  paintHealth();
});

/* 微信消息：wechat.ps1 用 UI 自动化读微信会话列表（微信 4.x 不发系统通知） */
api.on('wechat', showNotifCard);


api.on('notif', (n) => {
  const app = String(n.app || '').toLowerCase();
  if (!/wechat|weixin|微信/.test(app) && !/wechat|weixin|微信/.test(String(n.title || ''))) return;
  showNotifCard({ chat: n.title, body: n.body });
});

/* init */
paintDsh();
paintDisplay();
paintMusic();
paintHealth();
applyView();
invalidate();
api.displayCmd({ id: 900, c: 'list' });
api.log('renderer ready');
