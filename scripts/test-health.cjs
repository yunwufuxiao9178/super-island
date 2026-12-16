'use strict';
/*
 * 超级岛健康看门狗回归测试（纯 Node，不启动 Electron）：
 *   node scripts\test-health.cjs
 */
const assert = require('assert');
const { createHealthRegistry, MODULES } = require('../app/health.cjs');

function make() {
  const events = [];
  const logs = [];
  const health = createHealthRegistry({
    send: (channel, payload) => events.push({ channel, payload }),
    log: (...a) => logs.push(a.join(' ')),
    staleMs: 30000,
    startupGraceMs: 45000,
    wakeGraceMs: 45000,
    watchdogMs: 5000,
  });
  function tickAt(t) { return health.tick(t); }
  function last(module) {
    for (let i = events.length - 1; i >= 0; i--) if (events[i].payload.module === module) return events[i].payload;
    return null;
  }
  function okAll(t) { for (const m of MODULES) health.report(m, 'ok', m + ' normal'); }
  return { health, events, logs, tickAt, last, okAll };
}

const tests = [];
function test(name, fn) { tests.push([name, fn]); }

test('report dedupes identical values and updates when status changes', () => {
  const { health, events, last } = make();
  health.start(0);
  health.report('media', 'ok', '媒体后台正常');
  health.report('media', 'ok', '媒体后台正常');
  assert.strictEqual(events.length, 1);
  health.report('wechat', 'warn', '微信已运行但读不到会话');
  assert.deepStrictEqual(last('wechat'), { module: 'wechat', status: 'warn', message: '微信已运行但读不到会话' });
});

test('no warnings during startup grace; silent modules are flagged after it', () => {
  const { health, tickAt } = make();
  health.start(0);
  for (let t = 5000; t <= 40000; t += 5000) assert.deepStrictEqual(tickAt(t), []);
  const flagged = tickAt(45000);
  assert.deepStrictEqual(flagged.sort(), MODULES.slice().sort());
});

test('healthy sidecars survive normal ticking', () => {
  const { health, tickAt, okAll } = make();
  health.start(0);
  okAll(0);
  for (let t = 5000; t <= 120000; t += 5000) {
    for (const m of MODULES) if (t % 10000 === 0) health.noteAlive(m, t);
    assert.deepStrictEqual(tickAt(t), []);
  }
});

test('a real missing heartbeat is flagged, and the next heartbeat clears the warning', () => {
  const { health, tickAt, okAll, last, events } = make();
  health.start(0);
  okAll(0);
  let flagged = [];
  for (let t = 5000; t <= 50000; t += 5000) {
    // media stops sending after t=0, all others keep their 10s heartbeat
    for (const m of MODULES.slice(1)) health.noteAlive(m, t);
    flagged = tickAt(t);
  }
  assert.deepStrictEqual(flagged, ['media']);
  assert.deepStrictEqual(last('system'), { module: 'system', status: 'ok', message: 'system normal' });
  const warn = events.filter(e => e.payload.module === 'media').pop().payload;
  assert.strictEqual(warn.status, 'warn');
  assert.match(warn.message, /未响应/);
  // media's next message comes back: restore what media itself last reported (functional ok)
  health.noteAlive('media', 60000);
  assert.deepStrictEqual(last('media'), { module: 'media', status: 'ok', message: 'media normal' });
  assert.deepStrictEqual(tickAt(65000), []);
});

test('a module\'s own warning is preserved across a watchdog false alarm', () => {
  const { health, tickAt, okAll, last } = make();
  health.start(0);
  okAll(0);
  health.report('wechat', 'warn', '微信已运行但读不到会话');
  // A watchdog warning must not overwrite the functional state...
  let flagged = [];
  for (let t = 5000; t <= 50000; t += 5000) {
    for (const m of MODULES) if (m !== 'wechat') health.noteAlive(m, t);
    flagged = tickAt(t);
  }
  assert.ok(flagged.includes('wechat'));
  assert.match(last('wechat').message, /未响应/);
  // ...and after a heartbeat the module's real state comes back.
  health.noteAlive('wechat', 55000);
  assert.deepStrictEqual(last('wechat'), { module: 'wechat', status: 'warn', message: '微信已运行但读不到会话' });
});

test('sleep/resume timer gap is not blamed on sidecars (tick gap detection)', () => {
  const { health, tickAt, okAll, logs, last } = make();
  health.start(0);
  okAll(0);
  assert.deepStrictEqual(tickAt(5000), []);
  assert.deepStrictEqual(tickAt(9000), []);
  // 14 minutes of sleep: the next interval callback sees a huge wall-clock gap.
  const woke = 14 * 60000;
  assert.deepStrictEqual(tickAt(woke), []);
  assert.ok(logs.some(l => l.includes('watchdog gap')));
  assert.strictEqual(last('media').status, 'ok');
  // still inside the grace window: no warning
  for (let t = woke + 5000; t < woke + 45000; t += 5000) assert.deepStrictEqual(tickAt(t), []);
  // if a sidecar never comes back after grace, it is legitimately flagged
  assert.ok(tickAt(woke + 45000).length === MODULES.length);
});

test('powerMonitor resume resets the baseline even if a tick fired first', () => {
  const { health, tickAt, okAll, last } = make();
  health.start(0);
  okAll(0);
  tickAt(5000);
  health.resume(500000);
  for (let t = 505000; t < 545000; t += 5000) {
    for (const m of MODULES) health.noteAlive(m, t);
    assert.deepStrictEqual(tickAt(t), []);
  }
  assert.strictEqual(last('system').status, 'ok');
});

test('after resume, a sidecar that never reports back is still caught', () => {
  const { health, tickAt, okAll } = make();
  health.start(0);
  okAll(0);
  tickAt(5000);
  health.resume(500000);
  let flagged = [];
  for (let t = 505000; t <= 550000; t += 5000) {
    for (const m of MODULES.slice(1)) health.noteAlive(m, t);
    flagged = tickAt(t);
  }
  assert.deepStrictEqual(flagged, ['media']);
});

test('resend replays the latest shown health after a renderer reload', () => {
  const { health, events, okAll } = make();
  health.start(0);
  okAll(0);
  health.report('media', 'warn', 'media read failed');
  const before = events.length;
  health.resend();
  const resent = events.slice(before).map(e => e.payload);
  assert.strictEqual(resent.length, MODULES.length);
  assert.deepStrictEqual(resent.find(x => x.module === 'media'), { module: 'media', status: 'warn', message: 'media read failed' });
});

let failed = 0;
for (const [name, fn] of tests) {
  try { fn(); console.log('PASS ' + name); }
  catch (e) { failed++; console.error('FAIL ' + name + '\n  ' + (e && e.stack || e)); }
}
if (failed) { console.error(failed + ' failed'); process.exit(1); }
console.log('all ' + tests.length + ' health tests passed');
