'use strict';
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('island', {
  hide: (rect) => ipcRenderer.send('hide', rect),
  hitRect: (r) => ipcRenderer.send('hit-rect', r),
  cursorMove: (p) => ipcRenderer.send('cursor-move', p),
  mediaCmd: (obj) => ipcRenderer.send('media-cmd', obj),
  displayCmd: (obj) => ipcRenderer.send('display-cmd', obj),
  wechatCmd: (obj) => ipcRenderer.send('wechat-cmd', obj),
  toolCmd: (obj) => ipcRenderer.send('tool-cmd', obj),
  toolInvoke: (obj) => ipcRenderer.invoke('tool-invoke', obj),
  quit: () => ipcRenderer.send('quit'),
  recenter: () => ipcRenderer.send('recenter'),
  log: (s) => ipcRenderer.send('log', String(s)),
  on: (channel, cb) => {
    const allowed = ['media', 'dsh', 'display', 'notif', 'wechat', 'global-click', 'art', 'revive', 'health', 'game', 'system', 'weather', 'settings', 'v6-state', 'v6-notif', 'v6-history', 'v6-timer', 'v6-clipboard', 'art-cleared', 'system-action'];
    if (!allowed.includes(channel)) return;
    ipcRenderer.on(channel, (_e, payload) => cb(payload));
  },
});
