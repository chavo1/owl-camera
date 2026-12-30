// Owl Camera: a local app for Hikvision recorders. No dependencies.
// Listens on this computer only. The login stays in memory and is never logged.
import http from 'node:http';
import { randomBytes } from 'node:crypto';
import { execFile } from 'node:child_process';
import { appendFileSync, readFileSync, writeFileSync, mkdirSync, createWriteStream, existsSync } from 'node:fs';
import { unlink } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { Rtsp } from './src/rtsp.mjs';
import { Recorder } from './src/isapi.mjs';
import { saveAsMp4 } from './src/remux.mjs';
import * as control from './src/control.mjs';

const PAGE = new URL('./index.html', import.meta.url);
const SAVE_DIR = process.env.OWL_SAVE_DIR || join(homedir(), 'Movies', 'Owl Camera');
const CONFIG_DIR = process.env.OWL_CONFIG_DIR || join(homedir(), 'Library', 'Application Support', 'Owl Camera');
const CONFIG = join(CONFIG_DIR, 'config.json');
const LOG = join(CONFIG_DIR, 'video.log');
const TIME = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/;
const sessions = new Map();
let port = Number(process.env.PORT ?? 8110);

const bad = m => Object.assign(new Error(m), { bad: true });
const time = t => { if (!TIME.test(t)) throw bad('Bad time'); return t; };
const number = (n, min, max) => { if (!Number.isInteger(n) || n < min || n > max) throw bad('Bad number'); return n; };
const camera = n => number(n, 1, 256);
const track = q => camera(q.camera) * 100 + 1;

// Notes about recent streams, for finding faults. Holds no login and no video.
try { writeFileSync(LOG, ''); } catch {}
let logged = 0;
function log(text) {
  if ((logged += text.length) > 1e6) return;
  try { appendFileSync(LOG, `${new Date().toISOString()} ${text}\n`); } catch {}
}

function savedAddress() {
  try { return String(JSON.parse(readFileSync(CONFIG, 'utf8')).address || ''); } catch { return ''; }
}

function parseAddress(text) {
  const m = /^\s*(?:http:\/\/)?([a-z0-9.-]+)(?::(\d{1,5}))?\/?\s*$/i.exec(String(text));
  if (!m) throw bad('Enter the recorder address, for example 192.168.1.64.');
  return { address: m[1] + (m[2] ? `:${m[2]}` : ''), host: m[1], httpPort: Number(m[2] || 80) };
}

function freeName(name) {
  mkdirSync(SAVE_DIR, { recursive: true });
  const safe = name.replace(/[^\p{L}\p{N} ._-]/gu, '-').replace(/^\.+/, '').slice(0, 120) || 'Clip';
  const [, stem, ext] = /^(.*?)(\.\w+)?$/.exec(safe);
  let file = stem + (ext || '');
  for (let i = 2; existsSync(join(SAVE_DIR, file)); i++) file = `${stem} (${i})${ext || ''}`;
  return file;
}

async function readBody(req, max) {
  const parts = [];
  let size = 0;
  for await (const c of req) {
    if ((size += c.length) > max) throw bad('Too large');
    parts.push(c);
  }
  return Buffer.concat(parts);
}

const api = {
  async login(q) {
    if (typeof q.user !== 'string' || typeof q.pass !== 'string' || !q.user || /["\r\n]/.test(q.user)) throw bad('Enter your username and password.');
    const { address, host, httpPort } = parseAddress(q.address);
    const rec = new Recorder({ host, httpPort, rtspPort: Number(process.env.OWL_RTSP_PORT || 554), user: q.user, pass: q.pass });
    const device = await rec.device();
    const cameras = await rec.cameras();
    mkdirSync(CONFIG_DIR, { recursive: true });
    writeFileSync(CONFIG, JSON.stringify({ address }));
    const token = randomBytes(24).toString('hex');
    sessions.set(token, { rec, jobs: new Map(), pictures: [], stops: new Set() });
    return { token, device, cameras, address };
  },
  logout(q, s, token) {
    for (const stop of s.stops) stop();
    for (const j of s.jobs.values()) j.abort.abort();
    sessions.delete(token);
    return {};
  },
  status: (q, s) => s.rec.status(),
  month: (q, s) => s.rec.month(track(q), number(q.year, 2000, 2100), number(q.month, 1, 12)),
  day: (q, s) => s.rec.clips(track(q), time(q.from), time(q.to)),
  async ptz(q, s) {
    const c = camera(q.camera);
    const [moves, presets] = await Promise.all([control.canMove(s.rec, c), control.presets(s.rec, c)]);
    return { moves, presets };
  },
  async command(q, s) { await control.command(s.rec, camera(q.camera), q); return {}; },
  async pictures(q, s) {
    s.pictures = await control.pictures(s.rec, camera(q.camera), time(q.from), time(q.to));
    return s.pictures.map((p, id) => ({ id, time: p.time }));
  },
  settings: (q, s) => control.readSettings(s.rec, q.page, camera(q.camera)),
  async save(q, s) {
    const values = Object.fromEntries(Object.entries(q.values || {}).map(([k, v]) => [k, String(v)]));
    await control.writeSettings(s.rec, q.page, camera(q.camera), values);
    return control.readSettings(s.rec, q.page, camera(q.camera));
  },
  async clock(q, s) { await control.setClock(s.rec); return {}; },
  async restart(q, s) { await control.restart(s.rec); return {}; },
  download(q, s) {
    const start = time(q.start), end = time(q.end);
    if (start >= end) throw bad('The end must be after the start.');
    const id = randomBytes(6).toString('hex');
    const job = { id, label: `${start.slice(0, 10)} ${start.slice(11, 19)}`, size: Number(q.size) || 0, bytes: 0, state: 'waiting', abort: new AbortController() };
    s.jobs.set(id, job);
    // One at a time: recorders limit how many files they send at once.
    s.queue = (s.queue || Promise.resolve()).then(() => runDownload(s, job, track(q), start, end, String(q.name || 'Camera')));
    return { id };
  },
  jobs: (q, s) => [...s.jobs.values()].map(({ abort, ...j }) => j),
  cancel(q, s) { s.jobs.get(q.id)?.abort.abort(); return {}; },
  folder() {
    mkdirSync(SAVE_DIR, { recursive: true });
    execFile('/usr/bin/open', [SAVE_DIR]);
    return {};
  },
};

async function runDownload(s, job, trk, start, end, name) {
  if (job.abort.signal.aborted) { job.state = 'cancelled'; return; }
  job.state = 'saving';
  const file = freeName(`${name} ${start.slice(0, 19).replace('T', ' ').replace(/:/g, '.')}.mp4`);
  const path = join(SAVE_DIR, file);
  try {
    const res = await s.rec.download(trk, start, end, job.abort.signal);
    job.size = Number(res.headers['content-length']) || job.size;
    const info = await saveAsMp4(res, path, n => { job.bytes += n; });
    Object.assign(job, { state: 'done', file, seconds: Math.round(info.seconds) });
  } catch (e) {
    if (e.code !== 'EEXIST') await unlink(path).catch(() => {});
    job.state = job.abort.signal.aborted ? 'cancelled' : 'failed';
    job.error = e.message;
  }
}

// Message to the page: length (4), kind (1), time in microseconds (8), data.
function framer(res) {
  const write = (kind, t, data) => {
    const h = Buffer.alloc(13);
    h.writeUInt32BE(9 + data.length, 0);
    h[4] = kind;
    h.writeDoubleBE(t, 5);
    res.write(h);
    return res.write(data);
  };
  return { write, info: o => write(0, 0, Buffer.from(JSON.stringify(o))) };
}

function stream(q, s, res) {
  const cam = camera(q.camera);
  const playback = Boolean(q.start);
  let path = `/Streaming/Channels/${cam * 100 + (q.sub ? 2 : 1)}`, query = '';
  if (playback) {
    const compact = t => time(t).replace(/[-:]/g, '');
    path = `/ISAPI/streaming/tracks/${track(q)}`;
    query = `?starttime=${compact(q.start)}&endtime=${compact(q.end)}`;
  }
  const scale = q.scale === undefined ? 1 : Number(q.scale);
  if (![0.25, 0.5, 1, 2, 4].includes(scale)) throw bad('Bad speed');
  res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Cache-Control': 'no-store' });
  const { write, info } = framer(res);
  let skipping = false;
  const { rec } = s;
  const cam$ = new Rtsp({
    host: rec.host, port: rec.rtspPort, user: rec.user, pass: rec.pass,
    path, query, scale, playback, audio: scale === 1, log,
    on: {
      config: codec => info({ codec }),
      ready: o => info({ ready: true, ...o }),
      audio: pcm => write(3, 0, pcm),
      frame(key, t, data) {
        // Live video drops to the next key frame if the page falls behind;
        // recordings are held back instead, so nothing is skipped.
        if (!playback) {
          if (res.writableLength > 8e6) skipping = true;
          else if (key) skipping = false;
          if (skipping) return;
        }
        if (!write(key ? 1 : 2, t, data) && playback) {
          cam$.pause();
          res.once('drain', () => cam$.resume());
        }
      },
      end(error, flags) { s.stops.delete(stop); if (!res.destroyed) { info({ error, ...flags }); res.end(); } },
    },
  });
  const stop = () => cam$.close('Stopped.');
  s.stops.add(stop);
  res.on('close', stop);
  cam$.start();
}

async function alerts(s, res) {
  res.writeHead(200, { 'Content-Type': 'application/x-ndjson', 'Cache-Control': 'no-store' });
  const abort = new AbortController();
  const stop = () => abort.abort();
  s.stops.add(stop);
  res.on('close', stop);
  // A blank line now and then keeps the connection open.
  const beat = setInterval(() => res.write('\n'), 15000);
  try {
    await s.rec.alerts(e => { if (e.active && e.type !== 'videoloss') res.write(JSON.stringify(e) + '\n'); }, abort.signal);
  } catch (e) {
    if (!abort.signal.aborted) res.write(JSON.stringify({ error: e.message }) + '\n');
  }
  clearInterval(beat);
  s.stops.delete(stop);
  res.end();
}

const server = http.createServer(async (req, res) => {
  const reply = (code, o) => res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }).end(JSON.stringify(o));
  try {
    // Only this app's own page may use the server: blocks other sites and DNS rebinding.
    if (![`localhost:${port}`, `127.0.0.1:${port}`].includes(req.headers.host)) return reply(403, { error: 'Forbidden' });
    if (req.method === 'GET' && req.url === '/') {
      return res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Frame-Options': 'DENY',
        'Content-Security-Policy': "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; img-src blob: data:; media-src blob:",
      }).end(readFileSync(PAGE));
    }
    const name = /^\/api\/(\w+)$/.exec(req.url)?.[1];
    if (req.method !== 'POST' || !name) return reply(404, { error: 'Not found' });
    if (req.headers.origin !== `http://${req.headers.host}`) return reply(403, { error: 'Forbidden' });
    if (name === 'hello') return reply(200, { address: savedAddress() });

    const token = req.headers['x-session'];
    const s = sessions.get(token);
    if (name !== 'login' && !s) return reply(401, { error: 'Please sign in again.', signedOut: true });

    if (name === 'file') { // a snapshot or recording made in the page
      const file = freeName(decodeURIComponent(String(req.headers['x-name'] || '')));
      if (!/\.(png|jpg|mp4|webm)$/.test(file)) throw bad('Bad file type');
      await pipeline(req, createWriteStream(join(SAVE_DIR, file), { flags: 'wx' }));
      return reply(200, { file });
    }
    const q = JSON.parse((await readBody(req, 16384)).toString() || '{}');
    if (name === 'stream') return stream(q, s, res);
    if (name === 'alerts') return await alerts(s, res);
    if (name === 'picture') {
      const p = s.pictures[q.id];
      if (!p) throw bad('No such picture');
      const r = await s.rec.open('GET', p.path);
      if (r.statusCode !== 200) { r.resume(); throw new Error(`The recorder could not send this picture (${r.statusCode}).`); }
      res.writeHead(200, { 'Content-Type': 'image/jpeg' });
      return await pipeline(r, res);
    }
    if (!Object.hasOwn(api, name)) return reply(404, { error: 'Not found' });
    reply(200, await api[name](q, s, token) ?? {});
  } catch (e) {
    if (res.headersSent) return res.destroy();
    reply(e.bad || e instanceof SyntaxError ? 400 : e.auth ? 403 : 502, { error: e.message });
  }
});

// "npm start" also opens the page in the default browser.
function openPage() {
  if (process.argv.includes('--open') && process.platform === 'darwin') {
    execFile('open', [`http://localhost:${port}`], () => {});
  }
}

server.on('error', e => {
  console.error(e.code === 'EADDRINUSE' ? `Port ${port} is in use. If Owl Camera is already running, open http://localhost:${port}` : e.message);
  process.exit(1);
});
server.listen(port, '127.0.0.1', () => {
  port = server.address().port;
  console.log(`Owl Camera: http://localhost:${port}  (press Ctrl+C to stop)`);
  openPage();
});
// When started by the Mac app, stop with it.
if (process.env.OWL_APP) process.stdin.resume().on('end', () => process.exit(0));
