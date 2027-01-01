'use strict';
const $ = (id) => document.getElementById(id);
const api = window.island || createMock();

/* Browser preview bridge (used when the renderer is opened outside Electron). */
function createMock() {
  const subs = {};
  const emit = (ch, p) => (subs[ch] || []).forEach((fn) => fn(p));
  const mock = {
    hide(r) { mock.lastHide = r; },
    hitRect(r) { mock.lastHitRect = r; },
    cursorMove() {},
    mediaCmd(o) { mock.lastMediaCmd = o; },
    displayCmd(o) { mock.lastDisplayCmd = o; },
    wechatCmd(o) { mock.lastWechatCmd = o; },
    toolCmd() {},
    toolInvoke: async () => ({ ok: false, error: '当前预览不支持此操作' }),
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

const WIN_W = 780;
const STAGE_TOP = 4;
const DOT_SIZE = 32;
const DOT_GAP = 7;
const DOT_SPAN = DOT_SIZE + DOT_GAP; // 39px

const GEO = {
  clock: { w: 104, h: 36, r: 18 },
  lamps: { w: 118, h: 32, r: 16 },
  musicMini: { w: 220, h: 34, r: 17 },
  statusMini: { w: 164, h: 32, r: 16 },
  menu: { w: 206, h: 186, r: 26 },
  menuFull: { w: 224, h: 364, r: 26 },
  toolCard: { w: 420, h: 480, r: 30 },
  musicCard: { w: 340, h: 196, r: 30 },
  displayCard: { w: 340, h: 178, r: 30 },
  notifCard: { w: 340, h: 74, r: 24 },
};

/* 拖拽隐藏：超过 HIDE_START 开始上下收缩淡出，到达 HIDE_FULL 完全隐藏 */
const HIDE_START = 90;
const HIDE_FULL = 170;

const state = {
  view: 'clock',
  main: 'clock',       // clock | music
  secondary: null,     // null | 'music' | 'clock'
  dsh: 'idle',
  clockStyle: 'digital',
  statusMiniText: '',
  lyricsEnabled: true, // 设置：播放音乐时显示实时歌词
  manualClock: false,  // 用户在歌词态单击切到时间后置 true，避免被下次轮询强拉回歌词
  music: {
    ok: false, playing: false, status: 'none',
    title: '', artist: '', album: '', appId: '', sessions: [],
    pos: 0, posAt: 0, dur: 0, vol: 0.3, art: null,
    shuffle: false, repeat: 'None', canShuffle: true, canRepeat: true, muted: false,
  },
  lyrics: { key: '', ok: false, lines: [], idx: -1, text: '' },
  display: { mode: 'extend', displays: [], ready: false },
  drag: { down: false, moved: false, startX: 0, dx: 0, springX: 0, vx: 0, active: false, dir: 0 },
  hidden: false,
  phase: 'idle',       // 'idle' | 'reveal'
  sentHide: false,
  seeking: false,
  holding: false,
  notifTimer: null,
  notifChat: null,
  health: {},
  pendingArt: null,
};

/* 可由 v6.js 挂载的扩展钩子，彻底替代函数 monkey-patch */
const hooks = {
  doMenu: null,
  onPaintMusic: null,
  onHealthLabels: null,
  onViewChange: null,
  onLyricsToggle: null,
};
window.__islandHooks = hooks;

/* ---------------- sub-stepping spring physics ---------------- */
const SPRING_PRESETS = {
  expand:   { k: 310, d: 28 },  // 卡片展开：丝滑灵动，带轻微弹性
  collapse: { k: 440, d: 39 },  // 卡片收起：干脆贴合，零抽搐
  resize:   { k: 185, d: 27 },  // 同视图微调（如歌词句长自适应）：柔和呼吸
};
const FIXED_STEP = 1 / 240;

function newSpring(v, k, d) { return { x: v, v: 0, k, d }; }
const S = {
  w: newSpring(104, SPRING_PRESETS.expand.k, SPRING_PRESETS.expand.d),
  h: newSpring(36, SPRING_PRESETS.expand.k, SPRING_PRESETS.expand.d),
  r: newSpring(18, SPRING_PRESETS.expand.k, SPRING_PRESETS.expand.d),
  stage: newSpring(1, 240, 30),
};

function setSpringPreset(preset) {
  const motion = window.__motionScale == null ? 1 : window.__motionScale;
  const p = SPRING_PRESETS[preset] || SPRING_PRESETS.expand;
  const k = motion === 0 ? 100000 : p.k * motion;
  const d = motion === 0 ? 640 : p.d * Math.sqrt(motion);
  S.w.k = S.h.k = S.r.k = k;
  S.w.d = S.h.d = S.r.d = d;
}

function stepSpring(s, target, dt) {
  if (window.__motionScale === 0) {
    s.x = target; s.v = 0;
    return s.x;
  }
  let rem = dt;
  while (rem > 0) {
    const h = rem > FIXED_STEP ? FIXED_STEP : rem;
    const a = -s.k * (s.x - target) - s.d * s.v;
    s.v += a * h;
    s.x += s.v * h;
    rem -= h;
  }
  if (Math.abs(s.x - target) < 0.03 && Math.abs(s.v) < 0.03) { s.x = target; s.v = 0; }
  return s.x;
}

function springActive(s, target) {
  return Math.abs(s.x - target) > 0.03 || Math.abs(s.v) > 0.03;
}

/* 水滴式出现曲线 */
function droplet(t) {
  if (t <= 0) return 0;
  if (t >= 1) return 1;
  const c1 = 1.15;
  const c3 = c1 + 1;
  const u = t - 1;
  return 1 + c3 * u * u * u + c1 * u * u;
}

/* ---------------- geometry & view routing ---------------- */
function baseView() {
  if (state.statusMiniText) return 'statusMini';
  if (state.dsh !== 'idle') return 'lamps';
  if (state.main === 'music') return 'musicMini';
  return 'clock';
}

function currentView() {
  if (state.view === 'menu' || state.view === 'menuFull' || state.view === 'toolCard' ||
      state.view === 'musicCard' || state.view === 'displayCard' || state.view === 'notifCard') {
    return state.view;
  }
  return baseView();
}

function isCardOpen() {
  const v = state.view;
  return v === 'menu' || v === 'menuFull' || v === 'toolCard' ||
         v === 'musicCard' || v === 'displayCard' || v === 'notifCard';
}

let lastAppliedView = '';
function applyView(presetOverride) {
  // 动态同步一级菜单「显示歌词」快捷行高度
  const showLyricsShortcut = !!(state.music.playing && state.main !== 'music');
  const rowEl = $('menuLyricsRow');
  if (rowEl) rowEl.classList.toggle('hidden', !showLyricsShortcut);
  GEO.menu.h = showLyricsShortcut ? 216 : 186;

  const v = currentView();
  islandEl.dataset.view = v;
  const prevView = lastAppliedView;

  if (v !== prevView) {
    lastAppliedView = v;
    const nextG = GEO[v] || GEO.clock;
    const prevG = GEO[prevView] || GEO.clock;
    const growing = nextG.w * nextG.h >= prevG.w * prevG.h;
    setSpringPreset(presetOverride || (growing ? 'expand' : 'collapse'));
    if (hooks.onViewChange) hooks.onViewChange(v, prevView);
  } else if (presetOverride) {
    setSpringPreset(presetOverride);
  }

  const showDot = !!(state.secondary && !isCardOpen());
  dot.classList.toggle('show', showDot);
  dot.classList.toggle('left', state.secondary === 'clock');
  paintDot();
  paintHealth();
  positionHealthDot(S.w.x, S.h.x);
  reportHitRect(S.w.x, S.h.x);
  invalidate();
}

function setView(v) {
  state.view = v;
  applyView();
}

/* ---------------- zero-reflow hit rect & health dot ---------------- */
let lastRect = { x: 0, y: 0, w: 0, h: 0, hold: false };
let lastSentRectKey = '';

function computeHitRect(w, h) {
  const cw = Number.isFinite(w) ? w : S.w.x;
  const ch = Number.isFinite(h) ? h : S.h.x;
  const dotLeft = dot.classList.contains('left');
  const islandLeft = WIN_W / 2 - cw / 2 + state.drag.springX;
  let x = islandLeft;
  let right = islandLeft + cw;
  const y = STAGE_TOP;
  let bottom = STAGE_TOP + ch;

  if (state.secondary && dot.classList.contains('show')) {
    const dl = dotLeft ? (islandLeft - DOT_SPAN) : (islandLeft + cw + DOT_GAP);
    x = Math.min(x, dl);
    right = Math.max(right, dl + DOT_SIZE);
    bottom = Math.max(bottom, STAGE_TOP + DOT_SIZE);
  }
  return {
    x: Math.round(x - 6),
    y: Math.round(y - 6),
    w: Math.round(right - x + 12),
    h: Math.round(bottom - y + 12),
    hold: state.holding,
  };
}

function reportHitRect(w, h, force) {
  if (state.hidden) {
    if (lastSentRectKey !== 'hidden' || force) {
      lastSentRectKey = 'hidden';
      lastRect = { x: 0, y: 0, w: 0, h: 0, hold: false };
      try { api.hitRect(lastRect); } catch (_) {}
    }
    return;
  }
  const next = computeHitRect(w, h);
  const key = `${next.x},${next.y},${next.w},${next.h},${next.hold ? 1 : 0}`;
  if (!force && key === lastSentRectKey) return;
  lastSentRectKey = key;
  lastRect = next;
  try { api.hitRect(next); } catch (_) {}
}

function positionHealthDot(w, h) {
  const ind = $('healthDot');
  if (!ind || !ind.classList.contains('show')) return;
  const cw = Number.isFinite(w) ? w : S.w.x;
  const ch = Number.isFinite(h) ? h : S.h.x;
  const dotLeft = dot.classList.contains('left');
  const dotShow = dot.classList.contains('show');
  let cx = dotLeft ? (DOT_SIZE / 2) : (cw + DOT_GAP + DOT_SIZE / 2);
  if (dotShow) cx += dotLeft ? -(DOT_SIZE / 2 + 6) : (DOT_SIZE / 2 + 6);
  const cy = Math.max(ch, DOT_SIZE) / 2;
  ind.style.left = cx.toFixed(1) + 'px';
  ind.style.top = cy.toFixed(1) + 'px';
}

/* ---------------- frame loop (zero layout thrashing) ---------------- */
let lastT = performance.now();
let lastHitFrame = 0;
let rafId = 0;

function invalidate() {
  if (rafId) return;
  lastT = performance.now();
  rafId = requestAnimationFrame(frame);
}

function frame(now) {
  rafId = 0;
  const dt = Math.min(0.05, Math.max(0.001, (now - lastT) / 1000));
  lastT = now;

  const g = GEO[currentView()] || GEO.clock;
  const w = stepSpring(S.w, g.w, dt);
  const h = stepSpring(S.h, g.h, dt);
  const r = stepSpring(S.r, g.r, dt);
  islandEl.style.width = w.toFixed(2) + 'px';
  islandEl.style.height = h.toFixed(2) + 'px';
  islandEl.style.borderRadius = r.toFixed(2) + 'px';

  // drag follow (sub-stepped)
  const targetX = state.drag.active ? state.drag.dx : 0;
  if (!state.drag.active) {
    if (Math.abs(state.drag.springX) > 0.05 || Math.abs(state.drag.vx) > 0.05) {
      let rem = dt;
      while (rem > 0) {
        const step = rem > FIXED_STEP ? FIXED_STEP : rem;
        const a = -210 * (state.drag.springX - targetX) - 28 * state.drag.vx;
        state.drag.vx += a * step;
        state.drag.springX += state.drag.vx * step;
        rem -= step;
      }
      if (Math.abs(state.drag.springX) < 0.08 && Math.abs(state.drag.vx) < 0.08) {
        state.drag.springX = 0; state.drag.vx = 0;
      }
    }
  } else {
    state.drag.springX = state.drag.dx;
    state.drag.vx = 0;
  }

  const stageTarget = state.drag.active
    ? 1 - Math.max(0, Math.min(1, (Math.abs(state.drag.dx) - HIDE_START) / (HIDE_FULL - HIDE_START)))
    : (state.hidden ? 0 : 1);
  const stage = stepSpring(S.stage, stageTarget, dt);

  const dotLeft = dot.classList.contains('left');
  const baseX = dotLeft ? -(DOT_SPAN / 2) : (DOT_SPAN / 2);
  const islandW = Math.max(1, w);
  const islandL = dotLeft ? DOT_SPAN : 0;

  let sx = 1, sy = 1, op = 1;
  let origin = '50% 50%';
  if (state.phase === 'reveal') {
    const sc = droplet(stage);
    sx = sc; sy = sc;
    op = Math.min(1, stage * 1.2);
    origin = (islandL + islandW / 2).toFixed(1) + 'px 50%';
    if (stage > 0.999) state.phase = 'idle';
  } else {
    const compress = Math.max(0, 1 - stage);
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
  row.style.transform = `translate3d(${(baseX + state.drag.springX).toFixed(2)}px, 0, 0) scale(${sx.toFixed(4)}, ${sy.toFixed(4)})`;
  row.style.opacity = op.toFixed(4);

  positionHealthDot(w, h);

  // 动画期间每 40ms 同步一次纯数学计算的热区（零 Reflow）
  const moving = springActive(S.w, g.w) || springActive(S.h, g.h) || springActive(S.r, g.r) ||
                 springActive(S.stage, stageTarget) ||
                 state.drag.active || Math.abs(state.drag.springX - targetX) > 0.08 || Math.abs(state.drag.vx) > 0.08;

  if (!moving || now - lastHitFrame > 40) {
    lastHitFrame = now;
    reportHitRect(w, h);
  }

  row.classList.toggle('inert', state.hidden && stage < 0.05);
  if (state.hidden && !state.sentHide && stage < 0.05) {
    state.sentHide = true;
    const hideW = w + DOT_SPAN;
    api.hide({ x: Math.round((WIN_W - hideW) / 2), y: STAGE_TOP, w: Math.round(hideW), h: Math.round(Math.max(h, DOT_SIZE)) });
  }

  if (moving) invalidate();
}

/* ---------------- real-time lyrics engine ---------------- */
function estimateTextPx(str) {
  let px = 0;
  for (let i = 0; i < str.length; i++) {
    px += str.charCodeAt(i) > 255 ? 13 : 7.4;
  }
  return Math.ceil(px);
}

function currentPlaybackPos() {
  const m = state.music;
  let p = Number(m.pos) || 0;
  if (m.playing && !state.seeking && m.posAt > 0) {
    const elapsed = Math.max(0, (Date.now() - m.posAt) / 1000);
    p += elapsed;
  }
  if (m.dur > 0) p = Math.min(m.dur, p);
  return Math.max(0, p);
}

function findLyricIndex(lines, posSec) {
  if (!lines || !lines.length) return -1;
  const target = posSec + 0.15; // 提前 150ms 微微领跑，观感最跟拍
  let lo = 0, hi = lines.length - 1, ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (lines[mid].t <= target) { ans = mid; lo = mid + 1; }
    else hi = mid - 1;
  }
  // 如果当前正好落在间奏空行，回溯最近一句非空歌词或返回 -1（显示歌名）
  if (ans >= 0 && !lines[ans].text) return -1;
  return ans;
}

function setMiniDisplayText(text, animate) {
  const titleEl = $('miniTitle');
  if (!titleEl) return;
  const fallback = state.music.title
    ? (state.music.artist ? `${state.music.title} · ${state.music.artist}` : state.music.title)
    : '未在播放';
  const next = (text || '').trim() || fallback;
  if (titleEl.textContent === next && !animate) return;

  titleEl.textContent = next;
  titleEl.classList.remove('lyric-enter', 'lyric-scroll');
  titleEl.style.removeProperty('--marquee-x');
  titleEl.style.removeProperty('--marquee-dur');

  const textPx = estimateTextPx(next);
  // 胶囊宽 = 左侧 padding(9) + 封面(20) + gap(8) + 文字左右留白(24) + 右侧 padding(12) ≈ textPx + 73
  const targetW = Math.max(168, Math.min(360, textPx + 66));
  if (Math.abs(GEO.musicMini.w - targetW) >= 10) {
    GEO.musicMini.w = targetW;
    if (currentView() === 'musicMini') {
      setSpringPreset('resize');
      invalidate();
    }
  }

  // 超长句（超过 360px 胶囊可见宽度 ~292px）平滑左右微滚
  const availPx = targetW - 68;
  if (textPx > availPx + 8) {
    const overflow = textPx - availPx + 10;
    const durSec = Math.max(4.5, Math.min(12, overflow / 24 + 2.5));
    titleEl.style.setProperty('--marquee-x', `-${overflow}px`);
    titleEl.style.setProperty('--marquee-dur', `${durSec.toFixed(1)}s`);
    titleEl.classList.add('lyric-scroll');
  } else if (animate) {
    void titleEl.offsetWidth;
    titleEl.classList.add('lyric-enter');
  }
}

function syncLyricsTick(force) {
  const ly = state.lyrics;
  const pos = currentPlaybackPos();
  let idx = -1;
  let lineText = '';
  if (ly.ok && ly.lines.length) {
    idx = findLyricIndex(ly.lines, pos);
    if (idx >= 0) lineText = ly.lines[idx].text || '';
  }
  if (force || idx !== ly.idx || lineText !== ly.text) {
    const changed = lineText !== ly.text;
    ly.idx = idx;
    ly.text = lineText;
    setMiniDisplayText(lineText, changed && currentView() === 'musicMini');
    const mcLyric = $('mcLyric');
    if (mcLyric) mcLyric.textContent = lineText;
  }
}

/* 仅在音乐播放且页面可见时才运行进度/歌词定时推进，暂停时 0 开销 */
let mediaTickTimer = 0;
function updateMediaLoop() {
  const need = state.music.playing && !document.hidden;
  if (need && !mediaTickTimer) {
    mediaTickTimer = setInterval(() => {
      if (!state.music.playing || document.hidden) { updateMediaLoop(); return; }
      if (state.view === 'musicCard' && !state.seeking) paintProgress();
      if (state.lyrics.ok && state.lyrics.lines.length) syncLyricsTick(false);
    }, 150);
  } else if (!need && mediaTickTimer) {
    clearInterval(mediaTickTimer);
    mediaTickTimer = 0;
  }
}
document.addEventListener('visibilitychange', updateMediaLoop);

/* ---------------- painting ---------------- */
function fmt(s) {
  s = Math.max(0, Math.round(s || 0));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

let lastPosText = '';
let lastDurText = '';
function paintProgress() {
  const m = state.music;
  const pos = currentPlaybackPos();
  const ratio = m.dur > 0 ? Math.min(1, pos / m.dur) : 0;
  const pct = (ratio * 100).toFixed(2) + '%';
  $('mcFill').style.width = pct;
  $('mcKnob').style.left = pct;
  const pt = fmt(pos);
  const dt = fmt(m.dur);
  if (pt !== lastPosText) { lastPosText = pt; $('mcPos').textContent = pt; }
  if (dt !== lastDurText) { lastDurText = dt; $('mcDur').textContent = dt; }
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
  $('mcTitle').textContent = m.title || '未在播放';
  $('mcArtist').textContent = m.artist || (m.ok ? '' : '未检测到播放器');
  $('mcPlay').textContent = m.playing ? '❚❚' : '▶';

  const img = $('mcArtImg');
  const artBox = $('mcArt');
  const miniLead = $('miniLead');
  const miniArt = $('miniArt');
  if (m.art) {
    if (img.src !== m.art) img.src = m.art;
    img.classList.add('on');
    artBox.classList.remove('ph');
    if (miniArt.src !== m.art) miniArt.src = m.art;
    miniLead.classList.add('has-art');
  } else {
    img.classList.remove('on');
    artBox.classList.add('ph');
    artBox.setAttribute('data-letter', (m.title || '♪').trim().charAt(0).toUpperCase());
    miniLead.classList.remove('has-art');
  }

  const volPct = Math.round((m.vol || 0) * 100) + '%';
  $('volFill').style.width = volPct;
  $('volKnob').style.left = volPct;

  paintDot();
  if (state.view === 'musicCard') paintProgress();
  syncLyricsTick(true);
  $('menuMusicSub').textContent = m.playing ? (m.title || '播放中') : (m.title ? '已暂停' : '未在播放');
  if (hooks.onPaintMusic) hooks.onPaintMusic();
}

function paintDot() {
  const m = state.music;
  if (state.secondary === 'clock') {
    dot.classList.remove('art');
    dot.classList.add('letter', 'hour');
    $('dotInner').textContent = String(new Date().getHours()).padStart(2, '0');
    dot.title = '切换显示时间';
    return;
  }
  if (state.secondary === 'music') {
    dot.classList.remove('hour');
    dot.title = '打开音乐控制卡';
    const img = $('dotArt');
    if (m.art) {
      if (img.src !== m.art) img.src = m.art;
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

function paintHealth() {
  const labels = (hooks.onHealthLabels && hooks.onHealthLabels()) ||
    { media: '音乐', display: '显示', wechat: '微信', game: '游戏守卫', system: '系统', notifications: '通知' };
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
  positionHealthDot(S.w.x, S.h.x);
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

/* ---------------- clock (1Hz aligned, analog-aware) ---------------- */
let clockStr = '';
let clockSecond = -1;
function watchTicksMarkup() {
  return Array.from({ length: 12 }, (_, i) => `<line class="${i % 3 === 0 ? 'major' : ''}" x1="16" y1="3" x2="16" y2="${i % 3 === 0 ? 5.2 : 4.4}" transform="rotate(${i * 30} 16 16)"></line>`).join('');
}

function paintClock() {
  const d = new Date();
  const second = d.getSeconds();
  if (second === clockSecond) return;
  clockSecond = second;
  const minute = d.getMinutes();
  const s = `${String(d.getHours()).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
  if (s !== clockStr) {
    clockStr = s;
    $('clockText').textContent = s;
    if (state.secondary === 'clock') $('dotInner').textContent = String(d.getHours()).padStart(2, '0');
  }
  if (state.clockStyle === 'analog') {
    const ticks = $('watchTicks');
    if (!ticks.childElementCount) ticks.innerHTML = watchTicksMarkup();
    $('hourHand').setAttribute('transform', `rotate(${(d.getHours() % 12 + minute / 60) * 30} 16 16)`);
    $('minuteHand').setAttribute('transform', `rotate(${(minute + second / 60) * 6} 16 16)`);
    $('secondHand').setAttribute('transform', `rotate(${second * 6} 16 16)`);
  }
}

paintClock();
setTimeout(() => {
  paintClock();
  setInterval(paintClock, 1000);
}, 1000 - (Date.now() % 1000) + 15);

/* ---------------- interactions ---------------- */
let suppressClick = false;
let lastDownAt = 0;
let lastDownX = -1;
let lastDownY = -1;
let lastRecoverAt = 0;

function setHold(v) {
  if (state.holding === v) return;
  state.holding = v;
  reportHitRect(S.w.x, S.h.x, true);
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
  if (hideP >= 1) { hideIsland(); return; }
  if (hideP > 0) { state.drag.dir = dir; return; }
  state.drag.dir = 0;
  if (dx < -55) {
    state.main = 'music';
    state.manualClock = false;
    state.secondary = state.music.playing ? 'music' : 'clock';
  } else if (dx > 55) {
    state.main = 'clock';
    state.manualClock = true;
    state.secondary = state.music.playing ? 'music' : null;
  }
  applyView();
}
window.addEventListener('pointerup', releaseDrag);
window.addEventListener('pointerleave', releaseDrag);
window.addEventListener('pointercancel', releaseDrag);

function showLyricsView() {
  state.manualClock = false;
  state.main = 'music';
  state.secondary = state.music.playing ? 'music' : 'clock';
  state.view = baseView();
  syncLyricsTick(true);
  applyView();
}

function showClockFromLyrics() {
  state.manualClock = true;
  state.main = 'clock';
  state.secondary = state.music.playing ? 'music' : null;
  state.view = baseView();
  applyView('collapse');
}

function handleIslandClick(t) {
  if (suppressClick) { suppressClick = false; return; }
  const view = currentView();
  if (view === 'toolCard') return;
  const menuRow = t && t.closest && t.closest('.menu-row');
  if ((view === 'menu' || view === 'menuFull') && menuRow) { doMenu(menuRow.dataset.act); return; }
  const dcb = t && t.closest && t.closest('.dc-btn');
  if (view === 'displayCard' && dcb) { setDisplayMode(dcb.dataset.mode); return; }
  const mc = t && t.closest && t.closest('[data-mc]');
  if (view === 'musicCard' && mc) { mediaAction(mc.dataset.mc); return; }
  if (view === 'notifCard') {
    if (state.notifChat) api.wechatCmd({ open: state.notifChat });
    closeCard();
    return;
  }
  if (isCardOpen()) { closeCard(); return; }
  // 显示歌词/音乐迷你条时：单击直接切回显示时间（不弹菜单）
  if (view === 'musicMini') {
    showClockFromLyrics();
    return;
  }
  setView('menu');
}

function handleDotClick() {
  if (state.secondary === 'music') openCard('musicCard');
  else if (state.secondary === 'clock') showClockFromLyrics();
}

islandEl.addEventListener('click', (e) => {
  if (performance.now() - lastRecoverAt < 400) return;
  handleIslandClick(e.target);
});

// 在歌词胶囊上右键单击可直接打开音乐控制卡
islandEl.addEventListener('contextmenu', (e) => {
  e.preventDefault();
  if (currentView() === 'musicMini' && state.music.ok && (state.music.title || state.music.playing)) {
    openCard('musicCard');
  }
});

dot.addEventListener('click', (e) => {
  e.stopPropagation();
  if (performance.now() - lastRecoverAt < 400) return;
  handleDotClick();
});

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
  if (state.hidden) return;
  if (v === 'musicCard') { paintMusic(); paintProgress(); }
  state.view = v;
  applyView();
  if (state.notifTimer) { clearTimeout(state.notifTimer); state.notifTimer = null; }
}

function closeCard() {
  if (!isCardOpen()) return;
  state.view = baseView();
  applyView();
}

/* ---------------- hide / revive ---------------- */
function hideIsland() {
  state.view = baseView();
  applyView();
  state.hidden = true;
  state.phase = 'idle';
  state.sentHide = false;
  state.drag.dir = 0;
  reportHitRect(0, 0, true);
}

api.on('revive', reviveIsland);

function reviveIsland() {
  if (!state.hidden) return;
  state.hidden = false;
  state.phase = 'reveal';
  reportHitRect(S.w.x, S.h.x, true);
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
  if (act === 'showLyrics') { showLyricsView(); return; }
  if (hooks.doMenu && hooks.doMenu(act)) return;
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

/* ---------------- progress seek & volume ---------------- */
const progEl = $('mcProgress');
progEl.addEventListener('pointerdown', (e) => {
  e.stopPropagation();
  state.seeking = true;
  seekTo(e.clientX);
  try { progEl.setPointerCapture(e.pointerId); } catch (_) {}
});
progEl.addEventListener('pointermove', (e) => { if (state.seeking) seekTo(e.clientX); });
progEl.addEventListener('pointerup', (e) => {
  e.stopPropagation();
  if (state.seeking) {
    state.seeking = false;
    state.music.posAt = Date.now();
    if (state.music.dur > 0) api.mediaCmd({ c: 'seek', v: state.music.pos });
    syncLyricsTick(true);
  }
});
function seekTo(px) {
  const r = progEl.getBoundingClientRect();
  const ratio = Math.min(1, Math.max(0, (px - r.left) / r.width));
  state.music.pos = ratio * (state.music.dur || 0);
  state.music.posAt = Date.now();
  paintProgress();
}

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
  const pct = Math.round(v * 100) + '%';
  $('volFill').style.width = pct;
  $('volKnob').style.left = (v * 100).toFixed(2) + '%';
  const now = performance.now();
  if (force || now - volTimer > 30) { volTimer = now; api.mediaCmd({ c: 'vol', v }); }
}
volEl.addEventListener('pointerdown', (e) => {
  e.stopPropagation();
  volDragging = true;
  try { volEl.setPointerCapture(e.pointerId); } catch (_) {}
  volApply(e.clientX, true);
});
window.addEventListener('pointermove', (e) => { if (volDragging) volApply(e.clientX, false); });
window.addEventListener('pointerup', (e) => {
  if (!volDragging) return;
  volDragging = false;
  volApply(e.clientX, true);
});
window.addEventListener('pointercancel', () => { volDragging = false; });

document.querySelectorAll('.mc-btn').forEach((b) => {
  b.addEventListener('pointerdown', (e) => e.stopPropagation());
  b.addEventListener('click', (e) => { e.stopPropagation(); mediaAction(b.dataset.mc); });
});
progEl.addEventListener('click', (e) => e.stopPropagation());
volEl.addEventListener('click', (e) => e.stopPropagation());

/* ---------------- ipc data ---------------- */
api.on('media', (m) => {
  const prevPlaying = state.music.playing;
  const prevTrack = `${state.music.title || ''}|${state.music.artist || ''}|${state.music.album || ''}`;
  const nextTrack = `${m.title || ''}|${m.artist || ''}|${m.album || ''}`;
  const trackChanged = prevTrack !== nextTrack;
  const nextPos = typeof m.pos === 'number' ? m.pos : state.music.pos;
  const nextPosAt = (typeof m.posAt === 'number' && m.posAt > 0) ? m.posAt : Date.now();

  Object.assign(state.music, {
    ok: !!m.ok,
    playing: !!m.playing,
    status: m.status || 'none',
    title: m.title || '',
    artist: m.artist || '',
    album: m.album || '',
    appId: m.appId || '',
    sessions: m.sessions || [],
    shuffle: !!m.shuffle,
    repeat: m.repeat || 'None',
    canShuffle: m.canShuffle,
    canRepeat: m.canRepeat,
    muted: !!m.muted,
    dur: typeof m.dur === 'number' ? m.dur : state.music.dur,
    vol: typeof m.vol === 'number' && m.vol >= 0 ? m.vol : state.music.vol,
  });

  if (!state.seeking) {
    state.music.pos = nextPos;
    state.music.posAt = nextPosAt;
  }

  if (trackChanged) {
    state.music.art = m.art || null;
    state.lyrics = { key: '', ok: false, lines: [], idx: -1, text: '' };
  } else if (m.art) {
    state.music.art = m.art;
  }
  applyPendingArt();

  // 隐藏时音乐开始播放：自动水滴弹出
  if (m.playing && !prevPlaying && state.hidden) reviveIsland();

  // 播放音乐时自动进入实时歌词胶囊；停止/暂停时自动回到时间胶囊
  if (state.music.playing) {
    if (state.lyricsEnabled && !state.manualClock) {
      state.main = 'music';
      state.secondary = 'music';
    } else if (state.main === 'clock') {
      state.secondary = 'music';
    }
  } else {
    if (prevPlaying) state.manualClock = false;
    if (state.main === 'music') state.main = 'clock';
    if (state.secondary === 'music') state.secondary = null;
  }

  updateMediaLoop();
  paintMusic();
  if (!isCardOpen()) applyView();
});

api.on('lyrics', (payload) => {
  if (!payload) return;
  state.lyrics = {
    key: payload.key || '',
    ok: !!(payload.ok && Array.isArray(payload.lines) && payload.lines.length),
    lines: Array.isArray(payload.lines) ? payload.lines : [],
    idx: -1,
    text: '',
  };
  syncLyricsTick(true);
});

api.on('dsh', (msg) => {
  const next = msg.state || 'idle';
  if (next === state.dsh) return;
  state.dsh = next;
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

/* 指针停在通知卡片上时不自动收 */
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

/* init */
paintDsh();
paintDisplay();
paintMusic();
paintHealth();
applyView();
invalidate();
api.displayCmd({ id: 900, c: 'list' });
api.log('renderer ready v7.0.0');
