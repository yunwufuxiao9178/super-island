'use strict';
/*
 * 后台模块的健康登记表。
 *
 * 以前主进程只有一个 healthCache：看门狗发现心跳超时就把模块覆盖成「后台未响应」，
 * 但后面只有部分侧车会再报一次 ok。系统从待机恢复时，所有侧车的心跳都停在睡前，
 * 看门狗会误判全部掉线，而 system / notifications / wechat 的警告会一直亮黄点。
 *
 * 这里把「模块自己报的功能状态」和「看门狗的生命周期判断」分开：
 *  - report()    侧车报来的真实状态（媒体是否可读、微信界面是否读得到等）
 *  - noteAlive() 收到任何一条消息/心跳就说明它还在；如果之前被看门狗误判，恢复原状态
 *  - tick()      看门狗；定时器自身被系统挂起（睡眠/冻结）造成的时间跳变不给模块记黑锅
 *  - resume()    系统 resume 事件，与 tick 的 gap 检测互为兜底
 */

const MODULES = ['media', 'display', 'wechat', 'game', 'system', 'notifications'];

function createHealthRegistry(options = {}) {
  const {
    send = () => {},
    log = () => {},
    staleMs = 30000,
    startupGraceMs = 45000,
    wakeGraceMs = 45000,
    watchdogMs = 5000,
    modules = MODULES,
  } = options;

  const lastShown = new Map();   // module -> 最近一次发给渲染层的 health JSON
  const reported = new Map();    // module -> 模块自己最后一次 report 的状态（不包含看门狗的覆盖）
  const seen = new Map();        // module -> 最近一次收到消息/心跳的时间
  const stale = new Set();       // 看门狗当前标记为「未响应」的模块
  let startedAt = null;
  let wakeGraceUntil = 0;
  let lastTickAt = null;

  function show(module, status, message) {
    const value = { module, status: status || 'ok', message: message || '' };
    const key = JSON.stringify(value);
    if (lastShown.get(module) === key) return false;
    lastShown.set(module, key);
    send('health', value);
    log('health', module, value.status, value.message);
    return true;
  }

  /* 侧车自己报来的功能状态：记下来，之后心跳恢复时恢复到这里。 */
  function report(module, status, message) {
    if (!module) return;
    const value = { status: status || 'ok', message: message || '' };
    reported.set(module, value);
    stale.delete(module);
    show(module, value.status, value.message);
  }

  /* 任何来自模块的消息都算它还活着。看门狗误判过的话，清掉警告并恢复它自己的最后状态。 */
  function noteAlive(module, now = Date.now()) {
    if (!module) return;
    seen.set(module, now);
    if (!stale.has(module)) return;
    stale.delete(module);
    const prev = reported.get(module);
    show(module, prev ? prev.status : 'ok', prev ? prev.message : '后台已恢复响应');
  }

  function start(now = Date.now()) {
    startedAt = now;
    lastTickAt = now;
    wakeGraceUntil = 0;
  }

  /* 系统从待机恢复：给所有侧车重新计时、留出宽限，不把睡眠时间算成心跳超时。 */
  function resume(now = Date.now()) {
    for (const module of modules) seen.set(module, now);
    wakeGraceUntil = Math.max(wakeGraceUntil, now + wakeGraceMs);
    lastTickAt = now;
  }

  /*
   * 返回本次仍然超时的模块（首次超时或还没恢复的），调用方据此尝试 recover。
   * 如果这次 tick 比预期晚了很多，说明主进程整体被挂起（待机）或卡住了，
   * 这不是某个侧车的错：重置心跳基线并进入宽限期。
   */
  function tick(now = Date.now()) {
    if (startedAt == null) startedAt = now;
    if (lastTickAt == null) lastTickAt = now;
    const gap = now - lastTickAt;
    lastTickAt = now;
    if (gap > watchdogMs * 2) {
      log('watchdog gap', Math.round(gap), 'ms; reset heartbeat baseline');
      resume(now);
    }
    if (now - startedAt < startupGraceMs) return [];
    if (now < wakeGraceUntil) return [];
    const flagged = [];
    for (const module of modules) {
      const last = seen.get(module) || 0;
      if (now - last > staleMs) {
        if (!stale.has(module)) {
          stale.add(module);
          show(module, 'warn', '后台未响应，正在尝试自动恢复');
        }
        flagged.push(module);
      }
    }
    return flagged;
  }

  /* 渲染层重载 / 崩溃恢复后，把当前状态重推一遍（和以前 healthCache 的用途一致）。 */
  function resend() {
    for (const key of lastShown.values()) send('health', JSON.parse(key));
  }

  function snapshot() {
    return {
      seen: Object.fromEntries(seen),
      reported: Object.fromEntries(reported),
      stale: Array.from(stale),
      startedAt,
      wakeGraceUntil,
      lastTickAt,
    };
  }

  return { report, noteAlive, start, resume, tick, resend, snapshot };
}

module.exports = { createHealthRegistry, MODULES };
