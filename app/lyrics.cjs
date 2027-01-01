'use strict';
/*
 * Super Island real-time lyrics fetcher & LRC parser.
 * Zero external dependencies. Supports NetEase Cloud Music + LRCLIB with
 * on-disk caching under .bridge/lyrics-cache/ and race-safe track cancellation.
 */
const https = require('https');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const UA = 'SuperIsland/7.0 (Windows NT 10.0; Win64; x64)';
const MEM_LIMIT = 40;
const MISS_TTL_MS = 5 * 60 * 1000;

function cleanQuery(str) {
  return String(str || '')
    .replace(/[\(\[【（][^)\]】）]*(?:live|remaster|explicit|feat\.?|ft\.?|version|ver\.?|mix|edit|instrumental|伴奏|纯音乐|翻唱|dj)[^)\]】）]*[\)\]】）]/gi, ' ')
    .replace(/\s+-\s+(?:live|remaster|single|ep|album|radio edit).*$/i, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function hasCJK(str) {
  return /[\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff\uac00-\ud7af]/.test(str || '');
}

function norm(str) {
  return String(str || '')
    .toLowerCase()
    .replace(/[\s\-_'"`.,!?()\[\]【】（）·•/\\]+/g, '');
}

function httpsGetJson(url, headers = {}, timeoutMs = 7000) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, { headers: Object.assign({ 'User-Agent': UA }, headers), timeout: timeoutMs }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        return httpsGetJson(res.headers.location, headers, timeoutMs).then(resolve, reject);
      }
      if (res.statusCode < 200 || res.statusCode >= 300) {
        res.resume();
        return reject(new Error('HTTP ' + res.statusCode));
      }
      let raw = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        if (raw.length < 1024 * 1024) raw += chunk;
      });
      res.on('end', () => {
        try { resolve(JSON.parse(raw)); }
        catch (e) { reject(e); }
      });
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
  });
}

function parseLrc(lrcText) {
  if (!lrcText || typeof lrcText !== 'string') return [];
  let offsetSec = 0;
  const lines = [];
  const rawLines = lrcText.split(/\r?\n/);
  const tagRe = /\[(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?\]/g;
  const offsetRe = /^\[offset:\s*([+-]?\d+)\s*\]$/i;

  for (const raw of rawLines) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const om = trimmed.match(offsetRe);
    if (om) {
      offsetSec = Number(om[1]) / 1000;
      continue;
    }
    const times = [];
    tagRe.lastIndex = 0;
    let m;
    while ((m = tagRe.exec(trimmed)) !== null) {
      const min = Number(m[1]);
      const sec = Number(m[2]);
      let frac = 0;
      if (m[3]) {
        frac = m[3].length === 3 ? Number(m[3]) / 1000 : m[3].length === 2 ? Number(m[3]) / 100 : Number(m[3]) / 10;
      }
      const t = Math.max(0, min * 60 + sec + frac - offsetSec);
      times.push(Math.round(t * 1000) / 1000);
    }
    if (!times.length) continue;
    const text = trimmed.replace(tagRe, '').replace(/\s+/g, ' ').trim();
    for (const t of times) {
      lines.push({ t, text });
    }
  }

  lines.sort((a, b) => a.t - b.t);
  // Collapse consecutive identical timestamps (keep non-empty text) and consecutive blanks.
  const merged = [];
  for (const item of lines) {
    const prev = merged[merged.length - 1];
    if (prev && Math.abs(prev.t - item.t) < 0.04) {
      if (!prev.text && item.text) prev.text = item.text;
      continue;
    }
    if (!item.text && prev && !prev.text) continue;
    merged.push(item);
  }
  // Drop leading empty lines.
  while (merged.length && !merged[0].text) merged.shift();
  return merged;
}

function scoreCandidate(candTitle, candArtist, candDurSec, targetTitle, targetArtist, targetDurSec) {
  let score = 0;
  const nt = norm(targetTitle);
  const na = norm(targetArtist);
  const ct = norm(candTitle);
  const ca = norm(candArtist);
  if (ct && nt) {
    if (ct === nt) score += 60;
    else if (ct.includes(nt) || nt.includes(ct)) score += 35;
  }
  if (ca && na) {
    if (ca === na) score += 35;
    else if (ca.includes(na) || na.includes(ca)) score += 20;
  }
  if (candDurSec > 0 && targetDurSec > 0) {
    const diff = Math.abs(candDurSec - targetDurSec);
    if (diff <= 2) score += 20;
    else if (diff <= 5) score += 10;
    else if (diff > 20) score -= 20;
  }
  return score;
}

async function fetchFromNetEase(title, artist, dur) {
  const q = `${title} ${artist}`.trim();
  if (!q) return null;
  const headers = {
    Referer: 'https://music.163.com/',
    'Accept-Language': 'zh-CN,zh;q=0.9',
  };
  const searchUrl = 'https://music.163.com/api/search/get/web?s=' + encodeURIComponent(q) + '&type=1&offset=0&limit=6';
  const data = await httpsGetJson(searchUrl, headers, 6500);
  const songs = (data && data.result && data.result.songs) || [];
  if (!songs.length) return null;

  let best = null;
  let bestScore = -100;
  for (const s of songs) {
    const sArtist = (s.artists || []).map((a) => a.name).join(' ');
    const sDur = (Number(s.duration) || 0) / 1000;
    const sc = scoreCandidate(s.name, sArtist, sDur, title, artist, dur);
    if (sc > bestScore) {
      bestScore = sc;
      best = s;
    }
  }
  if (!best || bestScore < 20) return null;

  const lrcUrl = `https://music.163.com/api/song/lyric?id=${encodeURIComponent(best.id)}&lv=1&tv=0`;
  const lrcData = await httpsGetJson(lrcUrl, headers, 6500);
  const raw = lrcData && lrcData.lrc && lrcData.lrc.lyric;
  if (!raw) return null;
  const parsed = parseLrc(raw);
  if (!parsed.length) return null;
  return { source: 'netease', synced: true, lines: parsed };
}

async function fetchFromLrclib(title, artist, album, dur) {
  if (!title) return null;
  const params = new URLSearchParams();
  params.set('track_name', title);
  if (artist) params.set('artist_name', artist);
  if (album) params.set('album_name', album);
  if (dur > 0) params.set('duration', String(Math.round(dur)));

  try {
    const exact = await httpsGetJson('https://lrclib.net/api/get?' + params.toString(), {}, 6500);
    if (exact && exact.syncedLyrics) {
      const parsed = parseLrc(exact.syncedLyrics);
      if (parsed.length) return { source: 'lrclib', synced: true, lines: parsed };
    }
  } catch (_) {}

  const sq = new URLSearchParams();
  sq.set('track_name', title);
  if (artist) sq.set('artist_name', artist);
  const list = await httpsGetJson('https://lrclib.net/api/search?' + sq.toString(), {}, 6500);
  if (!Array.isArray(list) || !list.length) return null;

  let best = null;
  let bestScore = -100;
  for (const item of list) {
    if (!item || !item.syncedLyrics) continue;
    const sc = scoreCandidate(item.trackName, item.artistName, Number(item.duration) || 0, title, artist, dur);
    if (sc > bestScore) {
      bestScore = sc;
      best = item;
    }
  }
  if (!best || bestScore < 20) return null;
  const parsed = parseLrc(best.syncedLyrics);
  if (!parsed.length) return null;
  return { source: 'lrclib', synced: true, lines: parsed };
}

function createLyricsService({ BRIDGE, send, log }) {
  const cacheDir = path.join(BRIDGE, 'lyrics-cache');
  const mem = new Map();
  let lastTrackKey = '';
  let reqSeq = 0;

  function cacheKey(title, artist) {
    return `${norm(title)}|${norm(artist)}`;
  }

  function diskPath(key) {
    const hash = crypto.createHash('sha1').update(key).digest('hex').slice(0, 24);
    return path.join(cacheDir, hash + '.json');
  }

  function memSet(key, val) {
    if (mem.has(key)) mem.delete(key);
    mem.set(key, val);
    while (mem.size > MEM_LIMIT) {
      const oldest = mem.keys().next().value;
      mem.delete(oldest);
    }
  }

  function readCache(key) {
    if (mem.has(key)) {
      const v = mem.get(key);
      if (v.ok || Date.now() - v.at < MISS_TTL_MS) return v;
      mem.delete(key);
    }
    try {
      const p = diskPath(key);
      if (!fs.existsSync(p)) return null;
      const parsed = JSON.parse(fs.readFileSync(p, 'utf8'));
      if (parsed && Array.isArray(parsed.lines) && parsed.lines.length) {
        const entry = { ok: true, source: parsed.source || 'cache', lines: parsed.lines, at: Date.now() };
        memSet(key, entry);
        return entry;
      }
    } catch (_) {}
    return null;
  }

  function writeCache(key, entry) {
    memSet(key, entry);
    if (!entry.ok || !entry.lines || !entry.lines.length) return;
    try {
      fs.mkdirSync(cacheDir, { recursive: true });
      fs.writeFileSync(diskPath(key), JSON.stringify({ source: entry.source, lines: entry.lines }));
    } catch (_) {}
  }

  async function lookup(track) {
    const rawTitle = String(track.title || '').trim();
    const rawArtist = String(track.artist || '').trim();
    const rawAlbum = String(track.album || '').trim();
    const dur = Number(track.dur) || 0;
    const key = cacheKey(rawTitle, rawArtist);
    if (!rawTitle) {
      lastTrackKey = '';
      send('lyrics', { key: '', ok: false, lines: [] });
      return;
    }
    if (key === lastTrackKey) return;
    lastTrackKey = key;

    const cached = readCache(key);
    if (cached) {
      send('lyrics', { key, title: rawTitle, artist: rawArtist, ok: cached.ok, source: cached.source || '', lines: cached.lines || [] });
      return;
    }

    const mySeq = ++reqSeq;
    const title = cleanQuery(rawTitle) || rawTitle;
    const artist = cleanQuery(rawArtist) || rawArtist;
    const preferNetEase = hasCJK(rawTitle + rawArtist);
    const providers = preferNetEase
      ? [() => fetchFromNetEase(title, artist, dur), () => fetchFromLrclib(title, artist, rawAlbum, dur)]
      : [() => fetchFromLrclib(title, artist, rawAlbum, dur), () => fetchFromNetEase(title, artist, dur)];

    let result = null;
    for (const fn of providers) {
      try {
        const res = await fn();
        if (mySeq !== reqSeq) return; // track already changed
        if (res && res.lines && res.lines.length) {
          result = res;
          break;
        }
      } catch (e) {
        if (mySeq !== reqSeq) return;
        log('lyrics provider skip', e.message);
      }
    }

    if (mySeq !== reqSeq) return;
    const entry = result
      ? { ok: true, source: result.source, lines: result.lines, at: Date.now() }
      : { ok: false, source: '', lines: [], at: Date.now() };
    writeCache(key, entry);
    send('lyrics', { key, title: rawTitle, artist: rawArtist, ok: entry.ok, source: entry.source, lines: entry.lines });
  }

  function resend() {
    if (!lastTrackKey) return;
    const cached = readCache(lastTrackKey);
    if (cached) send('lyrics', { key: lastTrackKey, ok: cached.ok, source: cached.source || '', lines: cached.lines || [] });
  }

  function clearCache() {
    mem.clear();
    lastTrackKey = '';
    try {
      if (fs.existsSync(cacheDir)) {
        for (const f of fs.readdirSync(cacheDir)) {
          try { fs.unlinkSync(path.join(cacheDir, f)); } catch (_) {}
        }
      }
    } catch (_) {}
  }

  return { lookup, resend, clearCache, parseLrc };
}

module.exports = { createLyricsService, parseLrc };
