'use strict';
// Resolve a notification icon to a URL the renderer can display.
// 1) the toast's own <image placement="appLogoOverride"> when it points at a readable local file;
// 2) otherwise the icon Windows shows for the app's AppUserModelId (shell:AppsFolder), extracted
//    once by appicon.ps1 and cached under .bridge/icon-cache;
// 3) nothing -> the renderer keeps its text fallback.
const { execFileSync } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { pathToFileURL, fileURLToPath } = require('url');

const BRIDGE = path.join(__dirname, '..', '.bridge');
const ICON_DIR = path.join(BRIDGE, 'icon-cache');
const HELPER = path.join(__dirname, 'appicon.ps1');
const iconMiss = new Set();

function existingLocalPath(src) {
  if (!src) return '';
  try {
    if (/^file:\/\//i.test(src)) return fs.existsSync(fileURLToPath(src)) ? src : '';
    if (/^[a-z]:[\\/]/i.test(src)) return fs.existsSync(src) ? pathToFileURL(src).href : '';
  } catch (_) {}
  return '';
}

function iconOf(payload) {
  if (!payload) return '';
  const s = Buffer.from(payload).toString('utf8');
  const tags = s.match(/<image\b[^>]*>/gi) || [];
  const tag = tags.find(x => /placement\s*=\s*["']?appLogoOverride/i.test(x));
  if (!tag) return '';
  const m = tag.match(/\bsrc\s*=\s*["']([^"']+)["']/i);
  if (!m) return '';
  const src = m[1].replace(/&amp;/g, '&').trim();
  return existingLocalPath(src);
}

function aumidIcon(app) {
  const id = String(app || '').trim();
  if (!id || iconMiss.has(id)) return '';
  try {
    const key = crypto.createHash('sha1').update(id).digest('hex').slice(0, 20);
    const out = path.join(ICON_DIR, key + '.png');
    if (!fs.existsSync(out) || fs.statSync(out).size === 0) {
      fs.mkdirSync(ICON_DIR, { recursive: true });
      execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-File', HELPER, '-Aumid', id, '-Out', out], { timeout: 6000, windowsHide: true, stdio: 'ignore' });
    }
    if (fs.existsSync(out) && fs.statSync(out).size > 0) return pathToFileURL(out).href;
    iconMiss.add(id);
  } catch (_) { iconMiss.add(id); }
  return '';
}

module.exports = { iconOf, aumidIcon, existingLocalPath };
