'use strict';

const http = require('http');
const https = require('https');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');

const PORT = parseInt(process.env.PROXY_PORT || '9589', 10);
const SIGNER_URL = process.env.SIGNER_URL || 'http://127.0.0.1:9590';
const UPSTREAM_API = process.env.UPSTREAM_API || 'http://shortdramacat:9587';
const UPSTREAM_APIS = (process.env.UPSTREAM_APIS || UPSTREAM_API)
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);
const sdcNodes = UPSTREAM_APIS.map((url, idx) => ({
  idx,
  url,
  cooldownUntil: 0,
  cooldownMsg: '',
  loggedIn: false,
  nickname: '',
  share: false,
}));
let sdcRrIndex = 0;
const CACHE_DIR = process.env.CACHE_DIR || '/tmp/v5cache';
const SYNC_DIR = process.env.SYNC_DIR || '/tmp/v5sync';
const MAX_CACHE_FILES = 120;
const PLAY_TTL_MS = 10 * 60 * 1000;
const STATIC_RPC_TTL_MS = 5 * 60 * 1000;
const httpAgent = new http.Agent({ keepAlive: true, maxSockets: 32, keepAliveMsecs: 15000 });
const httpsAgent = new https.Agent({ keepAlive: true, maxSockets: 32, keepAliveMsecs: 15000 });
const PLAYBACK_UA = 'com.phoenix.read/73932 (Linux; U; Android 12; zh_CN_#Hans; PGT-AN10; Build/V417IR;tt-ok/3.12.13.20)';
const KDF_CONSTANTS = Buffer.from(
  '4dd4c2e6b83162090e52b3c7a6733ba41cb2462b829ab58a196b39db57177524f49baf7f08e8d68d26a72e37c1a95a2f1f05a51892aef2949732b62a38aadd58',
  'hex'
);

fs.mkdirSync(CACHE_DIR, { recursive: true });
fs.mkdirSync(SYNC_DIR, { recursive: true });
try {
  for (const f of fs.readdirSync(CACHE_DIR)) {
    if (f.endsWith('.raw') || f.endsWith('.tmp.mp4')) fs.unlinkSync(path.join(CACHE_DIR, f));
  }
} catch (_) {}

const playInfoCache = new Map();
const playInfoInFlight = new Map();
const playInfoFailures = new Map();
const staticRpcCache = new Map();
const mediaTokens = new Map();
const downloadInFlight = new Map();

function bitCount(n) {
  let c = 0;
  while (n) { c += n & 1; n >>>= 1; }
  return c;
}

function deriveKeyHex(value) {
  if (!value) return '';
  const raw = Buffer.from(value, 'base64');
  if (raw.length < 3) return '';
  try {
    const tagLength = (raw[0] ^ raw[1] ^ raw[2]) - 48;
    const contentLength = raw.length - tagLength - 1;
    if (tagLength >= 1 && contentLength >= 33 && contentLength < raw.length) {
      const seed = raw[raw.length - tagLength - 2] ^ raw[raw.length - tagLength - 1];
      const tag = Buffer.alloc(tagLength);
      for (let i = 0; i < tagLength; i++) tag[i] = raw[raw.length - tagLength + i] ^ seed;
      const tagStr = tag.toString('utf8');
      if (tagStr !== 'app_v2' && tagStr !== 'web_v2') {
        const decoded = Buffer.alloc(contentLength);
        let prevEven = 250, prevOdd = 85;
        for (let idx = 0; idx < contentLength; idx++) {
          const cur = raw[1 + idx];
          const prev = (idx % 2 === 0) ? prevEven : prevOdd;
          if (idx % 2 === 0) prevEven = cur; else prevOdd = cur;
          decoded[idx] = ((prev ^ cur) - 21 - bitCount(idx)) & 0xff;
        }
        const c0 = decoded[0];
        let padding = null;
        if (c0 >= 0x30 && c0 <= 0x39) padding = c0 - 0x30;
        else if (c0 >= 0x61 && c0 <= 0x7a) padding = c0 - 0x61 + 10;
        if (padding !== null && contentLength - padding - 1 === 32) {
          const hexKey = decoded.subarray(1, 33).toString('ascii');
          if (/^[0-9a-fA-F]{32}$/.test(hexKey)) return hexKey.toLowerCase();
        }
      }
    }
  } catch (_) {}
  const length = Math.min(raw.length - (raw[0] ^ raw[1] ^ raw[2]) + 47, raw.length - 1);
  if (length < 33) return '';
  const work = Buffer.from(raw.subarray(1, 1 + length));
  let a = 85, b = 246;
  for (let i = 0; i < work.length; i++) {
    const old = work[i];
    const prev = (i & 1) ? a : b;
    if (i & 1) a = old; else b = old;
    work[i] = (-21 - bitCount(i) + (prev ^ old)) & 0xff;
  }
  const hexKey = work.subarray(1, 33).toString('ascii');
  return /^[0-9a-fA-F]{32}$/.test(hexKey) ? hexKey.toLowerCase() : '';
}

function decryptUrl(value, seedBuf) {
  if (!seedBuf || !value) return value;
  try {
    const raw = Buffer.from(value, 'base64');
    if (raw.length < 20 || raw[0] !== 0xa8 || raw[2] !== 1 || raw[3] !== 0) return value;
    const h1 = crypto.createHash('sha512').update(seedBuf).digest();
    const h = crypto.createHash('sha512').update(Buffer.concat([h1, KDF_CONSTANTS])).digest();
    const cipherLen = Math.floor((raw.length - 4) / 16) * 16;
    const decipher = crypto.createDecipheriv('aes-128-cbc', h.subarray(0, 16), h.subarray(16, 32));
    decipher.setAutoPadding(false);
    const bytes = Buffer.concat([decipher.update(raw.subarray(4, 4 + cipherLen)), decipher.final()]);
    let end = bytes.length;
    const pad = bytes[end - 1];
    if (pad >= 1 && pad <= 16 && pad <= end) end -= pad;
    while (end > 0 && bytes[end - 1] === 0) end--;
    const out = bytes.subarray(0, end).toString('utf8');
    return out.startsWith('http') ? out : value;
  } catch (_) {
    return value;
  }
}

function asObject(val) {
  if (val && typeof val === 'object') return val;
  if (typeof val === 'string') {
    let text = val.trim();
    if (!text.startsWith('{')) {
      try { text = Buffer.from(text, 'base64').toString('utf8'); } catch (_) {}
    }
    try { return JSON.parse(text); } catch (_) { return null; }
  }
  return null;
}

function allUrls(row, seedBuf) {
  const candidates = [];
  if (typeof row.main_url === 'string' && row.main_url) candidates.push(row.main_url);
  if (typeof row.backup_url === 'string' && row.backup_url) candidates.push(row.backup_url);
  if (typeof row.backup_url_1 === 'string' && row.backup_url_1) candidates.push(row.backup_url_1);
  if (Array.isArray(row.backup_url_list)) {
    for (const u of row.backup_url_list) {
      if (typeof u === 'string' && u) candidates.push(u);
    }
  }
  const out = [];
  const seen = new Set();
  for (const val of candidates) {
    let resolved = '';
    if (val.startsWith('http')) {
      resolved = val;
    } else if (seedBuf) {
      const decrypted = decryptUrl(val, seedBuf);
      if (decrypted.startsWith('http')) resolved = decrypted;
    }
    if (!resolved) {
      try {
        const dec = Buffer.from(val, 'base64').toString('utf8').trim();
        if (dec.startsWith('http')) resolved = dec;
      } catch (_) {}
    }
    if (resolved && !seen.has(resolved)) {
      seen.add(resolved);
      out.push(resolved);
    }
  }
  return out;
}

function httpGetBuffer(url, headers = {}, redirects = 4, timeoutMs = 20000) {
  return new Promise((resolve, reject) => {
    const isHttps = url.startsWith('https:');
    const mod = isHttps ? https : http;
    const req = mod.get(url, { headers, timeout: timeoutMs, agent: isHttps ? httpsAgent : httpAgent }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && redirects > 0) {
        res.resume();
        return resolve(httpGetBuffer(res.headers.location, headers, redirects - 1, timeoutMs));
      }
      if (res.statusCode < 200 || res.statusCode >= 300) {
        res.resume();
        return reject(new Error('HTTP ' + res.statusCode));
      }
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve(Buffer.concat(chunks)));
      res.on('error', reject);
    });
    req.on('timeout', () => { req.destroy(new Error('timeout')); });
    req.on('error', reject);
  });
}

function setPlayCache(videoId, entry) {
  if (playInfoCache.size >= 100) playInfoCache.delete(playInfoCache.keys().next().value);
  playInfoCache.set(videoId, entry);
}

function getPlayCache(videoId) {
  const cached = playInfoCache.get(videoId);
  if (!cached) return null;
  const expiresAt = cached.expiresAt || (cached.ts + PLAY_TTL_MS);
  if (Date.now() >= expiresAt) {
    playInfoCache.delete(videoId);
    return null;
  }
  return cached;
}

function preparePreferredMedia(entry, preferredQuality) {
  if (entry.source !== 'v5') return;
  const { qualities } = entry.data;
  const target = qualities.find((quality) => quality.name === preferredQuality) || qualities.at(-1);
  const token = target.url.slice('/v5media/'.length);
  const media = mediaTokens.get(token);
  if (media) ensureMediaFile(token, media).catch(() => {});
}

async function resolvePlayInfoV5(videoId) {
  const rawBuf = await httpGetBuffer(`${SIGNER_URL}/playinfo?vid=${encodeURIComponent(videoId)}`, {}, 4, 15000);
  const json = JSON.parse(rawBuf.toString('utf8'));
  const code = json.code !== undefined ? json.code : (json.Code !== undefined ? json.Code : 0);
  if (code !== 0) throw new Error('upstream code ' + code);

  const data = json.data || {};
  const entries = data['1004'] || data.video_model_data || data;
  const entry = entries[videoId];
  if (!entry) throw new Error('missing video entry');
  const model = asObject(entry.video_model);
  if (!model) throw new Error('missing video_model');

  const fbUrl = typeof model.fallback_api === 'string'
    ? model.fallback_api
    : (model.fallback_api && typeof model.fallback_api.fallback_api === 'string' ? model.fallback_api.fallback_api : '');

  const byName = new Map();
  let skippedBytevc2 = 0;

  function collectFromSource(src) {
    if (!src) return;
    const seedText = src.key_seed || model.key_seed || '';
    const seedBuf = seedText ? Buffer.from(seedText, 'base64') : null;
    const list = src.video_list;
    const rows = Array.isArray(list) ? list : (list && typeof list === 'object' ? Object.values(list) : []);
    for (const row of rows) {
      if (!row) continue;
      const meta = row.video_meta || {};
      const codec = String(row.codec_type || meta.codec_type || '').toLowerCase();
      if (codec.includes('bytevc2') || codec.includes('h266') || codec.includes('vvc')) {
        skippedBytevc2++;
        continue;
      }
      const urls = allUrls(row, seedBuf);
      if (!urls.length) continue;

      const spade = row.spade_a || (row.encrypt_info && row.encrypt_info.spade_a) || '';
      const keyHex = spade ? deriveKeyHex(spade) : '';
      const width = meta.vwidth || row.vwidth || row.width || 0;
      const height = meta.vheight || row.vheight || row.height || 0;
      const defStr = String(meta.definition || row.definition || '');
      const numMatch = defStr.match(/\d+/);
      const num = numMatch ? parseInt(numMatch[0], 10) : (width && height ? Math.min(width, height) : 720);
      const name = `${num}p`;
      const score = (codec === 'h264' || codec === 'avc' || codec === 'avc1') ? 2 : 1;

      const prev = byName.get(name);
      if (!prev || score > prev.score) {
        byName.set(name, { name, num, url: urls[0], urls, keyHex, width, height, score });
      }
    }
  }

  collectFromSource(model);

  if (!byName.size && fbUrl) {
    const cleanFbUrl = fbUrl.replace(/codec_type=\d+/, 'codec_type=1').replace(/&force_fids=[^&]+/, '');
    const fbBuf = await httpGetBuffer(cleanFbUrl, { 'User-Agent': PLAYBACK_UA });
    const fbJson = JSON.parse(fbBuf.toString('utf8'));
    if (fbJson.video_info && fbJson.video_info.data) {
      collectFromSource(fbJson.video_info.data);
    }
  }

  const sorted = Array.from(byName.values()).sort((a, b) => a.num - b.num);
  if (!sorted.length) {
    if (skippedBytevc2 > 0) throw new Error('该集仅提供 bytevc2 编码，iOS 暂不支持');
    throw new Error('no playable qualities');
  }

  const qualities = sorted.map((q) => {
    const token = `${videoId}_${q.name}`;
    mediaTokens.set(token, { url: q.url, urls: q.urls, keyHex: q.keyHex, ts: Date.now() });
    if (mediaTokens.size > 400) {
      const oldest = mediaTokens.keys().next().value;
      mediaTokens.delete(oldest);
    }
    return { name: q.name, url: `/v5media/${token}`, width: q.width, height: q.height };
  });

  const expireSec = Number(model.url_expire || 0);
  const expiresAt = expireSec > (Date.now() / 1000) + 180
    ? Math.min(expireSec * 1000 - 120 * 1000, Date.now() + 2 * 3600 * 1000)
    : Date.now() + PLAY_TTL_MS;
  return { videoId, qualities, expiresAt };
}

function httpRangeProbe(url, headers = {}, redirects = 4, timeoutMs = 3500) {
  return new Promise((resolve, reject) => {
    const isHttps = url.startsWith('https:');
    const mod = isHttps ? https : http;
    const req = mod.get(url, {
      headers: { ...headers, Range: 'bytes=0-0' },
      timeout: timeoutMs,
      agent: isHttps ? httpsAgent : httpAgent,
    }, (res) => {
      res.resume();
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && redirects > 0) {
        return resolve(httpRangeProbe(res.headers.location, headers, redirects - 1, timeoutMs));
      }
      if (res.statusCode !== 206) {
        return reject(new Error('HTTP ' + res.statusCode));
      }
      const cr = String(res.headers['content-range'] || '');
      const m = /\/(\d+)$/.exec(cr);
      const len = m ? parseInt(m[1], 10) : 0;
      resolve({ url, len, acceptRanges: 'bytes' });
    });
    req.on('timeout', () => req.destroy(new Error('probe timeout')));
    req.on('error', reject);
  });
}

function httpDownloadRangeChunk(url, headers, start, end, fd, signal, redirects = 4, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) return reject(new Error('aborted'));
    const isHttps = url.startsWith('https:');
    const mod = isHttps ? https : http;
    let settled = false;
    let speedTimer = null;
    let hardTimer = null;
    let req = null;
    const cleanup = () => {
      if (speedTimer) { clearInterval(speedTimer); speedTimer = null; }
      if (hardTimer) { clearTimeout(hardTimer); hardTimer = null; }
      if (signal) signal.removeEventListener('abort', onAbort);
    };
    const onAbort = () => {
      if (req) req.destroy(new Error('aborted'));
    };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    req = mod.get(url, {
      headers: { ...headers, Range: `bytes=${start}-${end}` },
      timeout: timeoutMs,
      agent: isHttps ? httpsAgent : httpAgent,
    }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && redirects > 0) {
        cleanup();
        res.resume();
        return resolve(httpDownloadRangeChunk(res.headers.location, headers, start, end, fd, signal, redirects - 1, timeoutMs));
      }
      if (res.statusCode !== 206) {
        cleanup();
        res.resume();
        return reject(new Error('RANGE_STATUS_' + res.statusCode));
      }
      const expected = end - start + 1;
      let offset = start;
      let received = 0;
      const startedAt = Date.now();
      speedTimer = setInterval(() => {
        const elapsed = Date.now() - startedAt;
        if (elapsed >= 4000 && received < elapsed * 60) {
          req.destroy(new Error('chunk too slow'));
        }
      }, 1500);
      hardTimer = setTimeout(() => {
        req.destroy(new Error('chunk slow timeout'));
      }, 25000);
      res.on('data', (chunk) => {
        if (signal && signal.aborted) { req.destroy(new Error('aborted')); return; }
        try {
          fs.writeSync(fd, chunk, 0, chunk.length, offset);
          offset += chunk.length;
          received += chunk.length;
        } catch (err) {
          req.destroy(err);
        }
      });
      res.on('end', () => {
        cleanup();
        if (settled) return;
        settled = true;
        if (received !== expected) return reject(new Error(`short chunk ${received}/${expected}`));
        resolve();
      });
      res.on('error', (err) => {
        cleanup();
        if (settled) return;
        settled = true;
        reject(err);
      });
    });
    req.on('timeout', () => req.destroy(new Error('chunk timeout')));
    req.on('error', (err) => {
      cleanup();
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

async function httpDownloadFast(urls, destPath, headers = {}) {
  const list = Array.isArray(urls) && urls.length ? urls : [urls];
  let probe = null;
  let startIdx = 0;
  for (let i = 0; i < list.length; i++) {
    try {
      probe = await httpRangeProbe(list[i], headers, 4, 3500);
      startIdx = i;
      break;
    } catch (_) {}
  }

  if (probe && probe.acceptRanges === 'bytes' && probe.len >= 3145728) {
    const parts = probe.len >= 8388608 ? 4 : 2;
    const chunkSize = Math.ceil(probe.len / parts);
    const fd = fs.openSync(destPath, 'w');
    const ac = new AbortController();
    try {
      const jobs = [];
      for (let i = 0; i < parts; i++) {
        const start = i * chunkSize;
        const end = Math.min(probe.len - 1, (i + 1) * chunkSize - 1);
        if (start > end) break;
        jobs.push((async () => {
          let lastErr;
          for (let attempt = 0; attempt <= 1; attempt++) {
            if (ac.signal.aborted) throw new Error('aborted');
            const u = list[(startIdx + i + attempt) % list.length];
            try {
              await httpDownloadRangeChunk(u, headers, start, end, fd, ac.signal);
              return;
            } catch (err) {
              lastErr = err;
            }
          }
          ac.abort();
          throw lastErr;
        })());
      }
      await Promise.all(jobs);
      fs.closeSync(fd);
      return;
    } catch (_) {
      ac.abort();
      try { fs.closeSync(fd); } catch (_) {}
      try { fs.unlinkSync(destPath); } catch (_) {}
    }
  }

  let lastErr;
  for (let i = 0; i < list.length; i++) {
    try {
      await httpDownloadToFile(list[(startIdx + i) % list.length], destPath, headers, 4, 1);
      return;
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr || new Error('download failed');
}

function httpDownloadToFile(url, destPath, headers = {}, redirects = 4, retries = 1) {
  return new Promise((resolve, reject) => {
    const isHttps = url.startsWith('https:');
    const mod = isHttps ? https : http;
    const req = mod.get(url, { headers, timeout: 12000, agent: isHttps ? httpsAgent : httpAgent }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && redirects > 0) {
        res.resume();
        return resolve(httpDownloadToFile(res.headers.location, destPath, headers, redirects - 1, retries));
      }
      if (res.statusCode < 200 || res.statusCode >= 300) {
        res.resume();
        return reject(new Error('HTTP ' + res.statusCode));
      }
      const ws = fs.createWriteStream(destPath);
      let received = 0;
      const startedAt = Date.now();
      const speedTimer = setInterval(() => {
        const elapsed = Date.now() - startedAt;
        if (elapsed >= 4000 && received < elapsed * 60) {
          clearInterval(speedTimer);
          req.destroy(new Error('download too slow'));
        }
      }, 1500);
      res.on('data', (c) => { received += c.length; });
      res.pipe(ws);
      ws.on('finish', () => { clearInterval(speedTimer); ws.close(resolve); });
      ws.on('error', (err) => {
        clearInterval(speedTimer);
        try { fs.unlinkSync(destPath); } catch (_) {}
        reject(err);
      });
      res.on('error', (err) => {
        clearInterval(speedTimer);
        ws.destroy();
        try { fs.unlinkSync(destPath); } catch (_) {}
        if (retries > 0) return resolve(httpDownloadToFile(url, destPath, headers, redirects, retries - 1));
        reject(err);
      });
    });
    req.on('timeout', () => { req.destroy(new Error('timeout')); });
    req.on('error', (err) => {
      if (retries > 0) return resolve(httpDownloadToFile(url, destPath, headers, redirects, retries - 1));
      reject(err);
    });
  });
}

function pruneDiskCache() {
  try {
    const files = fs.readdirSync(CACHE_DIR)
      .filter((f) => f.endsWith('.mp4'))
      .map((f) => {
        const p = path.join(CACHE_DIR, f);
        return { p, mtime: fs.statSync(p).mtimeMs };
      })
      .sort((a, b) => b.mtime - a.mtime);
    for (let i = MAX_CACHE_FILES; i < files.length; i++) {
      try { fs.unlinkSync(files[i].p); } catch (_) {}
    }
  } catch (_) {}
}

function ffmpegDecrypt(rawPath, mp4Path, keyHex) {
  return new Promise((resolve, reject) => {
    const args = ['-y', '-v', 'error'];
    if (keyHex) args.push('-decryption_key', keyHex);
    args.push('-i', rawPath, '-c', 'copy', '-movflags', '+faststart', mp4Path);
    execFile('ffmpeg', args, { timeout: 30000 }, (err, _stdout, stderr) => {
      if (err) return reject(new Error(stderr || err.message));
      resolve();
    });
  });
}

async function ensureMediaFile(token, entry) {
  const mp4Path = path.join(CACHE_DIR, `${token}.mp4`);
  if (fs.existsSync(mp4Path)) {
    try { const now = new Date(); fs.utimesSync(mp4Path, now, now); } catch (_) {}
    return mp4Path;
  }
  if (!entry) throw new Error('expired');
  if (downloadInFlight.has(token)) return downloadInFlight.get(token);

  const p = (async () => {
    const rawPath = path.join(CACHE_DIR, `${token}.raw`);
    const tmpMp4 = path.join(CACHE_DIR, `${token}.tmp.mp4`);
    const t0 = Date.now();
    try {
      await httpDownloadFast(entry.urls || [entry.url], rawPath, { 'User-Agent': PLAYBACK_UA });
      const dlMs = Date.now() - t0;
      if (entry.keyHex) {
        await ffmpegDecrypt(rawPath, tmpMp4, entry.keyHex);
        fs.renameSync(tmpMp4, mp4Path);
      } else {
        fs.renameSync(rawPath, mp4Path);
      }
      const totalMs = Date.now() - t0;
      const sz = fs.statSync(mp4Path).size;
      console.log(`[v5media] ${token} ${sz}B dl=${dlMs}ms total=${totalMs}ms enc=${Boolean(entry.keyHex)}`);
      pruneDiskCache();
      return mp4Path;
    } catch (err) {
      try { fs.unlinkSync(tmpMp4); } catch (_) {}
      if (String(err && err.message).includes('HTTP 403') || String(err && err.message).includes('HTTP 410')) {
        const vid = token.split('_')[0];
        if (vid) playInfoCache.delete(vid);
        mediaTokens.delete(token);
      }
      throw err;
    } finally {
      try { fs.unlinkSync(rawPath); } catch (_) {}
    }
  })().finally(() => {
    downloadInFlight.delete(token);
  });

  downloadInFlight.set(token, p);
  return p;
}

function callNodeRpc(node, method, args = [], timeoutMs = 12000) {
  return new Promise((resolve, reject) => {
    const payload = Buffer.from(JSON.stringify({ method, args }), 'utf8');
    const target = new URL('/api/call', node.url);
    const req = http.request(
      target,
      {
        method: 'POST',
        agent: httpAgent,
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': payload.length,
          host: '127.0.0.1:9587',
          origin: 'http://127.0.0.1:9587',
          referer: 'http://127.0.0.1:9587/',
        },
        timeout: timeoutMs,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          try {
            resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
          } catch (e) {
            reject(e);
          }
        });
        res.on('error', reject);
      }
    );
    req.on('timeout', () => req.destroy(new Error('upstream timeout')));
    req.on('error', reject);
    req.end(payload);
  });
}

function updateNodeAccountState(node, statusData) {
  if (!statusData || typeof statusData !== 'object') return;
  node.loggedIn = Boolean(statusData.loggedIn);
  node.share = Boolean(statusData.share);
  const acc = statusData.account;
  node.nickname = (acc && typeof acc === 'object')
    ? String(acc.nickname || acc.name || acc.userName || acc.phone || acc.uid || '已登录账号')
    : (node.loggedIn ? '已登录账号' : '');
}

async function refreshAllAccountStatuses() {
  await Promise.allSettled(
    sdcNodes.map(async (node) => {
      try {
        let res = await callNodeRpc(node, 'AccountStatus', [], 5000);
        if (res && res.ok && res.data && res.data.share === true && !res.data.loggedIn) {
          await callNodeRpc(node, 'AccountSetShare', [false], 5000).catch(() => {});
          res = await callNodeRpc(node, 'AccountStatus', [], 5000);
        }
        if (res && res.ok && res.data) updateNodeAccountState(node, res.data);
      } catch (_) {}
    })
  );
  return sdcNodes.map((n) => ({
    slot: n.idx,
    loggedIn: n.loggedIn,
    share: n.share,
    nickname: n.nickname,
    cooldownSec: Math.max(0, Math.ceil((n.cooldownUntil - Date.now()) / 1000)),
  }));
}

function pickPreferredNode() {
  const now = Date.now();
  return (
    sdcNodes.find((n) => now >= n.cooldownUntil && n.loggedIn) ||
    sdcNodes.find((n) => now >= n.cooldownUntil) ||
    sdcNodes[0]
  );
}

function readJsonBody(req, maxBytes = 64 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (c) => {
      total += c.length;
      if (total > maxBytes) {
        req.destroy(new Error('body too large'));
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'));
      } catch (e) {
        reject(e);
      }
    });
    req.on('error', reject);
  });
}

async function callUpstreamPlayInfo(seriesId, videoId) {
  const now = Date.now();
  const len = sdcNodes.length;
  const start = (sdcRrIndex++) % len;
  const rotated = [];
  for (let i = 0; i < len; i++) rotated.push(sdcNodes[(start + i) % len]);
  const healthyLoggedIn = rotated.filter((n) => now >= n.cooldownUntil && n.loggedIn);
  const healthyAnon = rotated.filter((n) => now >= n.cooldownUntil && !n.loggedIn);
  const candidates = [...healthyLoggedIn, ...healthyAnon];

  if (!candidates.length) {
    const earliest = [...sdcNodes].sort((a, b) => a.cooldownUntil - b.cooldownUntil)[0];
    throw new Error((earliest && earliest.cooldownMsg) || '播放通道冷却恢复中，请稍候几秒再试');
  }

  let lastErr = null;
  for (const node of candidates) {
    try {
      const parsed = await callNodeRpc(node, 'PlayInfo', [seriesId, videoId], 8000);
      if (!parsed || !parsed.ok || !parsed.data || !Array.isArray(parsed.data.qualities) || !parsed.data.qualities.length) {
        throw new Error((parsed && parsed.error) || 'empty upstream qualities');
      }
      const filtered = parsed.data.qualities.filter((q) => {
        const c = String((q && q.codec) || '').toLowerCase();
        return !c.includes('bytevc2') && !c.includes('h266') && !c.includes('vvc');
      });
      if (!filtered.length) {
        const bErr = new Error('该集仅提供 bytevc2 编码，iOS 暂不支持');
        bErr.noFailover = true;
        throw bErr;
      }
      node.cooldownUntil = 0;
      node.cooldownMsg = '';
      parsed.data.qualities = filtered.map((q) => ({
        ...q,
        url: typeof q.url === 'string' && q.url.startsWith('/media/')
          ? `/sdcmedia/${node.idx}${q.url}`
          : q.url,
      }));
      return parsed.data;
    } catch (err) {
      if (err && err.noFailover) throw err;
      lastErr = err;
      const m = String((err && err.message) || err || '');
      const match = m.match(/预计约\s*(\d+)\s*秒后/);
      if (match || m.includes('暂无可切换') || m.includes('冷却')) {
        const sec = match ? parseInt(match[1], 10) : 10;
        node.cooldownUntil = Date.now() + Math.min(Math.max(sec, 5), 20) * 1000;
        node.cooldownMsg = m;
      } else if (m.includes('空响应') || m.includes('暂不可用')) {
        node.cooldownUntil = Date.now() + 8000;
        node.cooldownMsg = m;
      } else if (m.includes('timeout') || m.includes('ECONNREFUSED')) {
        node.cooldownUntil = Date.now() + 5000;
      }
    }
  }
  throw lastErr || new Error('播放通道繁忙，暂时无法获取播放地址');
}

function fetchSeriesDetailV5(sid) {
  return new Promise((resolve, reject) => {
    const req = http.get(`${SIGNER_URL}/detail?sid=${encodeURIComponent(sid)}`, { timeout: 15000 }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        try {
          const raw = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          if (res.statusCode >= 400 || raw.error) {
            return reject(new Error(raw.error || `signer HTTP ${res.statusCode}`));
          }
          const vd = raw && raw.data && raw.data[sid] && raw.data[sid].video_data;
          const list = (vd && Array.isArray(vd.video_list)) ? vd.video_list : [];
          if (!list.length) return reject(new Error('empty v5 detail video_list'));
          const intro = String(vd.series_intro || '').trim();
          const episodes = list
            .map((e) => {
              const vid = e && e.vid != null ? String(e.vid) : '';
              if (!/^[0-9]{1,30}$/.test(vid)) return null;
              let title = String(e.title || '').trim();
              if (title && intro && (title === intro || intro.includes(title))) title = '';
              return {
                index: Number(e.vid_index || 0),
                videoId: vid,
                title: title.slice(0, 30),
                cover: String(e.episode_cover || e.cover || ''),
                duration: Number(e.duration || 0),
              };
            })
            .filter(Boolean)
            .sort((a, b) => a.index - b.index);
          if (!episodes.length) return reject(new Error('no valid episodes in v5 detail'));
          const firstCover = (episodes.find((ep) => ep.cover) || {}).cover || '';
          resolve({
            id: String(sid),
            title: String(vd.series_title || sid),
            cover: String(vd.series_cover || firstCover),
            intro,
            episodeCount: Number(vd.episode_cnt || episodes.length),
            episodes,
          });
        } catch (err) {
          reject(err);
        }
      });
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error('signer detail timeout')));
    req.on('error', reject);
  });
}

function callUpstreamSeriesDetail(sid) {
  return new Promise((resolve, reject) => {
    const payload = Buffer.from(JSON.stringify({ method: 'SeriesDetail', args: [sid] }), 'utf8');
    const target = new URL('/api/call', pickPreferredNode().url);
    const req = http.request(
      target,
      {
        method: 'POST',
        agent: httpAgent,
        headers: {
          'content-type': 'application/json',
          'content-length': payload.length,
          host: '127.0.0.1:9587',
          origin: 'http://127.0.0.1:9587',
          referer: 'http://127.0.0.1:9587/',
        },
        timeout: 8000,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          try {
            const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            if (parsed && parsed.ok && parsed.data && Array.isArray(parsed.data.episodes) && parsed.data.episodes.length) {
              return resolve(parsed.data);
            }
            reject(new Error((parsed && parsed.error) || 'empty upstream detail'));
          } catch (e) {
            reject(e);
          }
        });
        res.on('error', reject);
      }
    );
    req.on('timeout', () => req.destroy(new Error('upstream detail timeout')));
    req.on('error', reject);
    req.end(payload);
  });
}

function isExternalPlatformId(id) {
  return typeof id === 'string' && id.includes(':');
}

async function resolveSeriesDetailUnified(sid) {
  const cacheKey = `SeriesDetail:${sid}`;
  const hit = staticRpcCache.get(cacheKey);
  if (hit && Date.now() - hit.ts < STATIC_RPC_TTL_MS) {
    return JSON.parse(hit.buf.toString('utf8'));
  }
  let data;
  try {
    if (isExternalPlatformId(sid)) {
      data = await callUpstreamSeriesDetail(sid);
    } else {
      // Race ShortDramaCat and V5 detail concurrently so 110001 errors add zero delay
      data = await Promise.any([
        callUpstreamSeriesDetail(sid),
        fetchSeriesDetailV5(sid),
      ]);
    }
  } catch (aggErr) {
    const errs = (aggErr && aggErr.errors) || [aggErr];
    throw new Error(errs.map((e) => (e && e.message) || e).join('; ') || '获取剧集详情失败');
  }
  const respObj = { ok: true, data };
  const buf = Buffer.from(JSON.stringify(respObj), 'utf8');
  staticRpcCache.set(cacheKey, { buf, headers: { 'content-type': 'application/json; charset=utf-8' }, ts: Date.now() });
  if (staticRpcCache.size > 150) {
    const oldest = staticRpcCache.keys().next().value;
    staticRpcCache.delete(oldest);
  }
  return respObj;
}

function forwardToShortDramaCat(req, res, bodyBuf, cacheMethod = '') {
  const target = new URL(req.url, pickPreferredNode().url);
  const fwdHeaders = {
    ...req.headers,
    host: '127.0.0.1:9587',
    origin: 'http://127.0.0.1:9587',
    referer: 'http://127.0.0.1:9587/',
    'content-length': bodyBuf.length,
  };
  if (cacheMethod) delete fwdHeaders['accept-encoding'];
  const proxyReq = http.request(
    target,
    {
      method: req.method,
      agent: httpAgent,
      headers: fwdHeaders,
      timeout: 30000,
    },
    (proxyRes) => {
      if (cacheMethod && proxyRes.statusCode === 200) {
        const chunks = [];
        proxyRes.on('data', (c) => chunks.push(c));
        proxyRes.on('end', () => {
          const buf = Buffer.concat(chunks);
          try {
            const parsedRes = JSON.parse(buf.toString('utf8'));
            if (parsedRes && parsedRes.ok) {
              staticRpcCache.set(cacheMethod, { buf, headers: proxyRes.headers, ts: Date.now() });
              if (staticRpcCache.size > 150) {
                const oldestKey = staticRpcCache.keys().next().value;
                staticRpcCache.delete(oldestKey);
              }
            }
          } catch (_) {}
          res.writeHead(200, proxyRes.headers);
          res.end(buf);
        });
        proxyRes.on('error', () => {
          if (!res.headersSent) res.writeHead(502);
          res.end();
        });
        return;
      }
      res.writeHead(proxyRes.statusCode || 502, proxyRes.headers);
      proxyRes.pipe(res);
    }
  );
  proxyReq.on('error', (err) => {
    if (!res.headersSent) res.writeHead(502, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: false, error: err.message }));
  });
  proxyReq.end(bodyBuf);
}

let v5CooldownUntil = 0;
let v5FailStreak = 0;
let sdcCooldownUntil = 0;
let sdcCooldownMsg = '';
let preloadPausedUntil = 0;
const V5_BACKOFF_MS = [15 * 1000, 60 * 1000, 3 * 60 * 1000];
const V5_HEDGE_DELAY_MS = 2500;
const PLAYINFO_RETRY_DELAY_MS = 3000;
const PRELOAD_PAUSE_MS = 15000;
async function resolvePlayInfoUnified(seriesId, videoId, forceRefresh, preload) {
  const pending = playInfoInFlight.get(videoId);
  if (pending) return pending;
  const now = Date.now();
  if (preload && (playInfoInFlight.size || now < preloadPausedUntil)) {
    throw Object.assign(new Error('当前播放优先，预热已暂停'), { code: 'PRELOAD_DEFERRED' });
  }
  const cached = !forceRefresh ? getPlayCache(videoId) : null;
  if (cached) return cached;
  const recentError = playInfoFailures.get(videoId);
  if (recentError && now < recentError.retryAt) throw recentError;
  playInfoFailures.delete(videoId);
  if (forceRefresh) playInfoCache.delete(videoId);

  const p = (async () => {
    const isExternal = isExternalPlatformId(seriesId) || isExternalPlatformId(videoId);
    const trySdc = async () => {
      const upstreamData = await callUpstreamPlayInfo(seriesId, videoId);
      sdcCooldownUntil = 0;
      sdcCooldownMsg = '';
      const ts = Date.now();
      return { data: upstreamData, source: 'sdc-fallback', ts, expiresAt: ts + 25 * 60 * 1000 };
    };
    if (isExternal) {
      const entry = await trySdc();
      setPlayCache(videoId, entry);
      return entry;
    }
    const tryV5 = async () => {
      if (Date.now() < v5CooldownUntil) throw new Error('v5 cooldown');
      try {
        const v5Data = await resolvePlayInfoV5(videoId);
        v5FailStreak = 0;
        v5CooldownUntil = 0;
        const expiresAt = v5Data.expiresAt || (Date.now() + PLAY_TTL_MS);
        delete v5Data.expiresAt;
        return { data: v5Data, source: 'v5', ts: Date.now(), expiresAt };
      } catch (v5Err) {
        const v5Msg = String((v5Err && v5Err.message) || v5Err || '');
        if (!v5Msg.includes('bytevc2')) {
          v5FailStreak++;
          if (v5FailStreak >= 2) {
            const idx = Math.min(v5FailStreak - 2, V5_BACKOFF_MS.length - 1);
            v5CooldownUntil = Date.now() + V5_BACKOFF_MS[idx];
          }
        }
        throw v5Err;
      }
    };

    let v5Timer;
    let startV5;
    const clearV5Timer = () => {
      if (v5Timer) {
        clearTimeout(v5Timer);
        v5Timer = undefined;
      }
    };
    const v5Attempt = new Promise((resolve, reject) => {
      startV5 = () => {
        clearV5Timer();
        tryV5().then(resolve, reject);
      };
      v5Timer = setTimeout(startV5, V5_HEDGE_DELAY_MS);
    });
    const sdcAttempt = trySdc().then(
      (res) => {
        clearV5Timer();
        return res;
      },
      (err) => {
        if (v5Timer) startV5();
        throw err;
      }
    );
    try {
      const entry = await Promise.any([sdcAttempt, v5Attempt]);
      clearV5Timer();
      setPlayCache(videoId, entry);
      return entry;
    } catch (aggErr) {
      const errs = (aggErr && aggErr.errors) || [aggErr];
      const bytevc2Err = errs.find((e) => String((e && e.message) || '').includes('bytevc2'));
      if (bytevc2Err) throw bytevc2Err;
      const errMsgs = errs.map((e) => String((e && e.message) || e || ''));
      const cooldownMsg = errMsgs.find((m) => m.includes('暂无可切换') || m.includes('秒后可注册') || m.includes('冷却'));
      const failedAt = Date.now();
      const allCooling = sdcNodes.every((n) => failedAt < n.cooldownUntil);
      const minNodeCd = allCooling ? Math.min(...sdcNodes.map((n) => n.cooldownUntil)) : 0;
      preloadPausedUntil = failedAt + PRELOAD_PAUSE_MS;
      const error = new Error(cooldownMsg || '播放通道繁忙，暂时无法获取播放地址');
      error.code = 'PLAYINFO_UNAVAILABLE';
      error.retryAt = Math.max(failedAt + PLAYINFO_RETRY_DELAY_MS, minNodeCd);
      if (playInfoFailures.size >= 100) playInfoFailures.delete(playInfoFailures.keys().next().value);
      playInfoFailures.set(videoId, error);
      throw error;
    } finally {
      clearTimeout(v5Timer);
    }
  })().finally(() => {
    playInfoInFlight.delete(videoId);
  });

  playInfoInFlight.set(videoId, p);
  return p;
}

function mergeSyncRecords(baseMap, incMap, maxEntries = 80) {
  const out = {};
  const addFrom = (src) => {
    if (!src || typeof src !== 'object' || Array.isArray(src)) return;
    for (const [k, v] of Object.entries(src)) {
      if (!v || typeof v !== 'object' || !k) continue;
      const cur = out[k];
      if (!cur || Number(v.updatedAt || 0) >= Number(cur.updatedAt || 0)) out[k] = v;
    }
  };
  addFrom(baseMap);
  addFrom(incMap);
  const keys = Object.keys(out).sort((a, b) => Number(out[b].updatedAt || 0) - Number(out[a].updatedAt || 0));
  if (keys.length > maxEntries) keys.slice(maxEntries).forEach((k) => delete out[k]);
  return out;
}

const server = http.createServer(async (req, res) => {
  try {
    if (req.url.startsWith('/api/sync')) {
      const u = new URL(req.url, 'http://127.0.0.1');
      const rawKey = String(u.searchParams.get('key') || '').trim();
      if (!/^[a-zA-Z0-9_-]{3,32}$/.test(rawKey)) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: '口令需为 3-32 位字母、数字、_ 或 -' }));
        return;
      }
      const syncFile = path.join(SYNC_DIR, `${rawKey}.json`);
      let existing = null;
      if (fs.existsSync(syncFile)) {
        try { existing = JSON.parse(fs.readFileSync(syncFile, 'utf8')); } catch (_) {}
      }
      if (req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({ ok: true, data: existing }));
        return;
      }
      if (req.method === 'POST') {
        const chunks = [];
        let totalBytes = 0;
        for await (const c of req) {
          totalBytes += c.length;
          if (totalBytes > 512 * 1024) {
            res.writeHead(413, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ ok: false, error: 'sync payload too large' }));
            return;
          }
          chunks.push(c);
        }
        const incoming = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
        const merged = incoming && incoming.replace === true
          ? { favorites: incoming.favorites || {}, history: incoming.history || {}, updatedAt: Date.now() }
          : {
              favorites: mergeSyncRecords(existing && existing.favorites, incoming && incoming.favorites, 100),
              history: mergeSyncRecords(existing && existing.history, incoming && incoming.history, 60),
              updatedAt: Date.now(),
            };
        const tmpFile = `${syncFile}.tmp.${Date.now()}`;
        fs.writeFileSync(tmpFile, JSON.stringify(merged), 'utf8');
        fs.renameSync(tmpFile, syncFile);
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({ ok: true, data: merged }));
        return;
      }
    }
    if (req.url === '/api/accounts' && req.method === 'GET') {
      const accounts = await refreshAllAccountStatuses();
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ ok: true, accounts }));
      return;
    }
    if (req.url === '/api/accounts/qr/start' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const node = sdcNodes[Number(body.slot) || 0];
      if (!node) {
        res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: '无效账号槽位' }));
        return;
      }
      const r = await callNodeRpc(node, 'AccountQrStart', [], 10000);
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(r));
      return;
    }
    if (req.url === '/api/accounts/qr/poll' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const node = sdcNodes[Number(body.slot) || 0];
      const loginId = String(body.loginId || '');
      if (!node || !loginId) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: '参数错误' }));
        return;
      }
      const r = await callNodeRpc(node, 'AccountQrPoll', [loginId], 10000);
      const st = r && r.data && String(r.data.status || '');
      if (r && r.ok && st && st !== 'pending' && st !== 'scanned' && st !== 'expired' && st !== 'cancelled' && st !== 'failed') {
        try {
          let acc = await callNodeRpc(node, 'AccountStatus', [], 5000);
          if (acc && acc.ok && acc.data && acc.data.share && !acc.data.loggedIn) {
            await callNodeRpc(node, 'AccountSetShare', [false], 5000).catch(() => {});
            acc = await callNodeRpc(node, 'AccountStatus', [], 5000);
          }
          if (acc && acc.ok && acc.data && acc.data.loggedIn) {
            updateNodeAccountState(node, acc.data);
            node.cooldownUntil = 0;
            node.cooldownMsg = '';
            r.accountStatus = acc.data;
          }
        } catch (_) {}
      }
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(r));
      return;
    }
    if (req.url === '/api/accounts/qr/cancel' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const node = sdcNodes[Number(body.slot) || 0];
      const loginId = String(body.loginId || '');
      if (!node || !loginId) {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      const r = await callNodeRpc(node, 'AccountQrCancel', [loginId], 5000).catch(() => ({ ok: true }));
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(r));
      return;
    }
    if (req.url === '/api/accounts/logout' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const node = sdcNodes[Number(body.slot) || 0];
      if (!node) {
        res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: '无效账号槽位' }));
        return;
      }
      const r = await callNodeRpc(node, 'AccountLogout', [], 8000);
      node.loggedIn = false;
      node.share = false;
      node.nickname = '';
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(r));
      return;
    }

    if (req.url === '/api/call' && req.method === 'POST') {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const bodyBuf = Buffer.concat(chunks);
      let parsed = null;
      try { parsed = JSON.parse(bodyBuf.toString('utf8')); } catch (_) {}
      if (parsed && parsed.method === 'SeriesDetail' && Array.isArray(parsed.args) && parsed.args[0]) {
        const sid = String(parsed.args[0] || '').trim();
        try {
          const resolved = await resolveSeriesDetailUnified(sid);
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify(resolved));
          return;
        } catch (err) {
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, error: (err && err.message) || '获取剧集详情失败' }));
          return;
        }
      }
      if (parsed && (parsed.method === 'FeedCategories' || parsed.method === 'RankPanel' || parsed.method === 'SearchSuggest' || parsed.method === 'Search' || parsed.method === 'Platforms' || parsed.method === 'AggregateSearch' || parsed.method === 'AggregateSearchSuggest' || parsed.method === 'AggregateRank' || parsed.method === 'AggregateNewSeries')) {
        const cacheKey = (parsed.method === 'SeriesDetail' || parsed.method === 'SearchSuggest' || parsed.method === 'Search' || parsed.method === 'AggregateSearch' || parsed.method === 'AggregateSearchSuggest' || parsed.method === 'AggregateRank' || parsed.method === 'AggregateNewSeries')
          ? `${parsed.method}:${Array.isArray(parsed.args) ? parsed.args.map(x => String(x || '')).join(':') : ''}`
          : parsed.method;
        const hit = staticRpcCache.get(cacheKey);
        if (hit && Date.now() - hit.ts < STATIC_RPC_TTL_MS) {
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(hit.buf);
          return;
        }
        return forwardToShortDramaCat(req, res, bodyBuf, cacheKey);
      }
      if (parsed && parsed.method === 'PlayInfo' && Array.isArray(parsed.args) && parsed.args[1]) {
        const seriesId = String(parsed.args[0] || '');
        const videoId = String(parsed.args[1]);
        const prefQ = parsed.args[2] ? String(parsed.args[2]) : '';
        const forceRefresh = Boolean(parsed.args[3]);
        const preload = parsed.args[4] === 'preload';
        try {
          const resolved = await resolvePlayInfoUnified(seriesId, videoId, forceRefresh, preload);
          if (!preload) preparePreferredMedia(resolved, prefQ);
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: true, data: resolved.data, source: resolved.source }));
          return;
        } catch (err) {
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({
            ok: false,
            error: err.message || '播放通道繁忙，暂时无法获取播放地址',
            code: err.code,
            retryAfterMs: err.retryAt ? Math.max(0, err.retryAt - Date.now()) : undefined,
          }));
          return;
        }
      }
      return forwardToShortDramaCat(req, res, bodyBuf);
    }

    const sdcMediaMatch = /^\/sdcmedia\/(\d+)(\/media\/.*)$/.exec(req.url);
    if (sdcMediaMatch && (req.method === 'GET' || req.method === 'HEAD')) {
      const node = sdcNodes[Number(sdcMediaMatch[1])];
      if (!node) {
        res.writeHead(404);
        res.end('invalid media slot');
        return;
      }
      const target = new URL(sdcMediaMatch[2], node.url);
      const headers = {
        host: '127.0.0.1:9587',
        origin: 'http://127.0.0.1:9587',
        referer: 'http://127.0.0.1:9587/',
      };
      if (req.headers.range) headers.range = req.headers.range;
      if (req.headers['if-range']) headers['if-range'] = req.headers['if-range'];
      const proxyReq = http.request(
        target,
        { method: req.method, agent: httpAgent, headers, timeout: 180000 },
        (proxyRes) => {
          const ct = String(proxyRes.headers['content-type'] || '').toLowerCase();
          const isM3u8 = req.method === 'GET' && proxyRes.statusCode === 200 && (ct.includes('mpegurl') || /\.m3u8(\?|$)/i.test(sdcMediaMatch[2]));
          if (!isM3u8) {
            res.writeHead(proxyRes.statusCode || 502, proxyRes.headers);
            proxyRes.pipe(res);
            return;
          }
          const chunks = [];
          proxyRes.on('data', (c) => chunks.push(c));
          proxyRes.on('end', () => {
            const raw = Buffer.concat(chunks).toString('utf8');
            const rewritten = raw
              .replace(/(^|\n)\/media\//g, `$1/sdcmedia/${node.idx}/media/`)
              .replace(/URI="\/media\//g, `URI="/sdcmedia/${node.idx}/media/`);
            const outBuf = Buffer.from(rewritten, 'utf8');
            const outHeaders = { ...proxyRes.headers, 'content-length': String(outBuf.length) };
            delete outHeaders['transfer-encoding'];
            delete outHeaders['content-encoding'];
            res.writeHead(200, outHeaders);
            res.end(outBuf);
          });
          proxyRes.on('error', () => {
            if (!res.headersSent) res.writeHead(502);
            res.end();
          });
        }
      );
      req.on('close', () => { if (!proxyReq.destroyed) proxyReq.destroy(); });
      proxyReq.on('timeout', () => proxyReq.destroy(new Error('media proxy timeout')));
      proxyReq.on('error', (err) => {
        if (!res.headersSent) res.writeHead(502);
        res.end(err.message);
      });
      proxyReq.end();
      return;
    }

    if (req.url.startsWith('/v5media/') && (req.method === 'GET' || req.method === 'HEAD')) {
      const token = req.url.slice('/v5media/'.length).split('?')[0].replace(/[^a-zA-Z0-9_.-]/g, '');
      const cachedMp4 = path.join(CACHE_DIR, `${token}.mp4`);
      const entry = mediaTokens.get(token);
      if (!entry && !fs.existsSync(cachedMp4)) {
        res.writeHead(404);
        res.end('expired');
        return;
      }
      const filePath = await ensureMediaFile(token, entry);
      const stat = fs.statSync(filePath);
      const total = stat.size;
      const etag = `"${total.toString(16)}-${Math.floor(stat.mtimeMs).toString(16)}"`;
      const lastModified = stat.mtime.toUTCString();
      const range = req.headers.range;
      if (range) {
        const m = /^bytes=(\d*)-(\d*)$/.exec(range);
        if (!m) {
          res.writeHead(416, { 'Content-Range': `bytes */${total}` });
          res.end();
          return;
        }
        const start = m[1] ? parseInt(m[1], 10) : Math.max(0, total - parseInt(m[2], 10));
        const end = m[2] ? Math.min(total - 1, parseInt(m[2], 10)) : total - 1;
        if (start > end || start >= total) {
          res.writeHead(416, { 'Content-Range': `bytes */${total}` });
          res.end();
          return;
        }
        res.writeHead(206, {
          'Content-Type': 'video/mp4',
          'Accept-Ranges': 'bytes',
          'Cache-Control': 'private, max-age=3600',
          'ETag': etag,
          'Last-Modified': lastModified,
          'X-Content-Type-Options': 'nosniff',
          'Content-Range': `bytes ${start}-${end}/${total}`,
          'Content-Length': end - start + 1,
        });
        if (req.method === 'HEAD') return res.end();
        const rs = fs.createReadStream(filePath, { start, end });
        res.on('close', () => { if (!rs.destroyed) rs.destroy(); });
        rs.on('error', () => { if (!res.destroyed) res.destroy(); });
        rs.pipe(res);
      } else {
        res.writeHead(200, {
          'Content-Type': 'video/mp4',
          'Accept-Ranges': 'bytes',
          'Cache-Control': 'private, max-age=3600',
          'ETag': etag,
          'Last-Modified': lastModified,
          'X-Content-Type-Options': 'nosniff',
          'Content-Length': total,
        });
        if (req.method === 'HEAD') return res.end();
        const rs = fs.createReadStream(filePath);
        res.on('close', () => { if (!rs.destroyed) rs.destroy(); });
        rs.on('error', () => { if (!res.destroyed) res.destroy(); });
        rs.pipe(res);
      }
      return;
    }

    res.writeHead(404);
    res.end('not found');
  } catch (err) {
    if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: false, error: err.message }));
  }
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`v5-proxy listening on 0.0.0.0:${PORT} (pool=${sdcNodes.length})`);
  setTimeout(() => { refreshAllAccountStatuses().catch(() => {}); }, 3000);
});
