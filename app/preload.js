'use strict';
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('island', {
  hide: (rect) => ipcRenderer.send('hide', rect),
  hitRect: (r) => ipcRenderer.send('hit-rect', r),
  mediaCmd: (obj) => ipcRenderer.send('media-cmd', obj),
  displayCmd: (obj) => ipcRenderer.send('display-cmd', obj),
  wechatCmd: (obj) => ipcRenderer.send('wechat-cmd', obj),
  quit: () => ipcRenderer.send('quit'),
  recenter: () => ipcRenderer.send('recenter'),
  log: (s) => ipcRenderer.send('log', String(s)),
  on: (channel, cb) => {
    const allowed = ['media', 'dsh', 'display', 'notif', 'wechat', 'global-click', 'art', 'revive', 'health'];
    if (!allowed.includes(channel)) return;
    ipcRenderer.on(channel, (_e, payload) => cb(payload));
  },
});
