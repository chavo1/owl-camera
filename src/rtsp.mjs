// Minimal RTSP client (RTP over TCP) for Hikvision recorders.
// Emits whole H.264/H.265 pictures in Annex B form and G.711 audio as 16-bit PCM.
import net from 'node:net';
import { createHash } from 'node:crypto';

const md5 = s => createHash('md5').update(s).digest('hex');
const START = Buffer.from([0, 0, 0, 1]);

const ULAW = Int16Array.from({ length: 256 }, (_, i) => {
  const u = ~i & 0xff;
  const t = (((u & 0x0f) << 3) + 0x84) << ((u & 0x70) >> 4);
  return u & 0x80 ? 0x84 - t : t - 0x84;
});
const ALAW = Int16Array.from({ length: 256 }, (_, i) => {
  const a = i ^ 0x55;
  const seg = (a & 0x70) >> 4;
  let t = (a & 0x0f) << 4;
  t = seg === 0 ? t + 8 : (t + 0x108) << (seg - 1);
  return a & 0x80 ? t : -t;
});

export const nalType = (codec, n) => codec === 'H265' ? (n[0] >> 1) & 0x3f : n[0] & 0x1f;
export const isKey = (codec, t) => codec === 'H265' ? t >= 16 && t <= 21 : t === 5;
export const isPicture = (codec, t) => codec === 'H265' ? t < 32 : t >= 1 && t <= 5;
export const setName = (codec, t) => (codec === 'H265' ? { 32: 'vps', 33: 'sps', 34: 'pps' } : { 7: 'sps', 8: 'pps' })[t];

// Removes the emulation-prevention bytes from the start of a NAL unit.
export function unescape(n, max = n.length) {
  const out = [];
  for (let i = 0, zeros = 0; i < n.length && out.length < max; i++) {
    if (zeros >= 2 && n[i] === 3) { zeros = 0; continue; }
    zeros = n[i] === 0 ? zeros + 1 : 0;
    out.push(n[i]);
  }
  return Buffer.from(out);
}

export function codecString(codec, sps) {
  const hex = b => b.toString(16).padStart(2, '0');
  if (codec === 'H264') return `avc1.${hex(sps[1])}${hex(sps[2])}${hex(sps[3])}`;
  const b = unescape(sps, 15);
  const compat = b.readUInt32BE(4);
  let rev = 0;
  for (let i = 0; i < 32; i++) if (compat & (1 << i)) rev = (rev | (1 << (31 - i))) >>> 0;
  const cons = [...b.subarray(8, 14)];
  while (cons.length && cons.at(-1) === 0) cons.pop();
  return ['hev1', ['', 'A', 'B', 'C'][b[3] >> 6] + (b[3] & 0x1f), rev.toString(16),
    (b[3] & 0x20 ? 'H' : 'L') + b[14], ...cons.map(x => x.toString(16))].join('.');
}

export class Rtsp {
  // on: { config(codec), frame(key, micros, data), audio(pcm), end(reason, {fatal, finished}) }
  constructor({ host, port = 554, user, pass, path, query = '', scale = 1, audio = false, playback = false, log = () => {}, on }) {
    Object.assign(this, { user, pass, scale, wantAudio: audio, playback, log, on });
    this.count = { frames: 0, held: 0, gaps: 0, nal: {}, channel: {}, payload: {} };
    this.pace = { late: [], jumps: [], worst: 0 };
    this.url = `rtsp://${host}:${port}${path}${query}`;
    this.buf = Buffer.alloc(0);
    this.cseq = 0;
    this.waiting = new Map();
    this.nals = [];
    this.sets = {};
    this.sock = net.connect(port, host);
    this.sock.setTimeout(playback ? 6000 : 15000, () => {
      if (this.paused) return;
      if (playback && this.frames) this.close('End of recording.', { finished: true });
      else this.close('The recorder stopped sending video.');
    });
    this.sock.on('data', d => { try { this.feed(d); } catch (e) { this.close(e.message); } });
    this.sock.on('error', e => this.close(`Cannot reach the recorder (${e.code || e.message}).`));
    this.sock.on('close', () => playback && this.frames
      ? this.close('End of recording.', { finished: true })
      : this.close('The recorder closed the connection.'));
  }

  // For the log: what arrived, never any picture or login data.
  summary() { return JSON.stringify({ ...this.count, sets: Object.keys(this.sets), codec: this.codec, videoCh: this.videoCh, audioCh: this.audioCh, pace: this.pace }); }

  // For the log: pictures that arrived late, or whose times are uneven, as [second, milliseconds].
  measure(step) {
    const ms = (this.time || 0) * 1000 / this.clock, behind = performance.now() - ms, { pace } = this;
    this.best = Math.min(this.best ?? behind, behind);
    const late = Math.round(behind - this.best), at = Number((ms / 1000).toFixed(2));
    pace.worst = Math.max(pace.worst, late);
    if (late > 100 && pace.late.length < 60) pace.late.push([at, late]);
    const gap = Math.round(step * 1000 / this.clock);
    if ((gap > 60 || gap < 20) && step && pace.jumps.length < 60) pace.jumps.push([at, gap]);
  }

  pause() { if (!this.paused) { this.paused = true; this.sock.pause(); } }
  resume() { if (this.paused) { this.paused = false; this.sock.resume(); } }

  close(reason, flags = {}) {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.keepalive);
    clearTimeout(this.report);
    this.log(`end: ${reason} ${this.summary()}`);
    for (const w of this.waiting.values()) w.reject(new Error(reason));
    // A TEARDOWN frees the recorder's stream slot at once.
    if (this.session && !this.sock.destroyed) this.send('TEARDOWN', this.base).catch(() => {});
    this.sock.end();
    setTimeout(() => this.sock.destroy(), 500).unref();
    this.on.end(reason, flags);
  }

  send(method, uri, headers = {}) {
    return new Promise((resolve, reject) => {
      const cseq = ++this.cseq;
      this.waiting.set(cseq, { resolve, reject });
      const h = { CSeq: cseq, 'User-Agent': 'owl-camera', ...headers };
      if (this.session) h.Session = this.session;
      if (this.realm !== undefined) {
        const ha1 = md5(`${this.user}:${this.realm}:${this.pass}`);
        const response = md5(`${ha1}:${this.nonce}:${md5(`${method}:${uri}`)}`);
        h.Authorization = `Digest username="${this.user}", realm="${this.realm}", nonce="${this.nonce}", uri="${uri}", response="${response}"`;
      }
      const lines = Object.entries(h).map(([k, v]) => `${k}: ${v}`);
      this.sock.write(`${method} ${uri} RTSP/1.0\r\n${lines.join('\r\n')}\r\n\r\n`);
    });
  }

  async request(method, uri, headers) {
    if (this.closed) throw new Error('closed');
    let r = await this.send(method, uri, headers);
    const note = () => { const { 'www-authenticate': _, ...h } = r.headers; this.log(`${method} ${uri} -> ${r.status} ${JSON.stringify(h)}${r.body ? `\n${r.body.trim()}` : ''}`); };
    if (r.status === 401) {
      const c = r.headers['www-authenticate'] || '';
      const nonce = /nonce="([^"]*)"/.exec(c)?.[1];
      // Answer each challenge once: repeating a wrong login could lock the account.
      if (nonce && nonce !== this.nonce) {
        this.realm = /realm="([^"]*)"/.exec(c)?.[1] ?? '';
        this.nonce = nonce;
        r = await this.send(method, uri, headers);
      }
    }
    if (method !== 'GET_PARAMETER') note();
    if (r.status === 401 || r.status === 403) {
      throw Object.assign(new Error('The recorder refused access to this video.'), { fatal: true });
    }
    if (r.status === 453) throw new Error('The recorder is sending too many streams. Close other viewers and try again.');
    if (r.status !== 200) throw new Error(`The recorder answered ${r.status} to ${method}.`);
    return r;
  }

  async start() {
    try {
      const d = await this.request('DESCRIBE', this.url, { Accept: 'application/sdp' });
      const parts = d.body.split(/\r?\n(?=m=)/);
      const video = parts.find(m => m.startsWith('m=video'));
      if (!video) throw new Error('The recorder offered no video here.');
      const enc = /a=rtpmap:(\d+) (H264|H265)\/(\d+)/i.exec(video);
      if (!enc) throw new Error('This camera uses a video format the app does not support.');
      this.videoType = Number(enc[1]);
      this.codec = enc[2].toUpperCase();
      this.clock = Number(enc[3]);
      for (const [, , v] of video.matchAll(/(sprop-[a-z-]+)=([^;\r\n]+)/g)) {
        for (const p of v.split(',')) if (p) this.remember(Buffer.from(p.trim(), 'base64'));
      }
      this.base = d.headers['content-base'] || this.url;
      const control = m => {
        const c = /a=control:(\S+)/.exec(m)?.[1] || '';
        return /^rtsp:/i.test(c) ? c : this.base.replace(/\/?$/, '/') + c;
      };
      this.videoCh = await this.setup(control(video), 0);

      const audio = parts.find(m => m.startsWith('m=audio'));
      const pt = audio && Number(/^m=audio \d+ \S+ (\d+)/.exec(audio)?.[1]);
      const table = audio && (pt === 0 || /PCMU\/8000/i.test(audio) ? ULAW : pt === 8 || /PCMA\/8000/i.test(audio) ? ALAW : null);
      if (table && this.wantAudio) {
        this.table = table;
        this.audioCh = await this.setup(control(audio), 2);
      }
      const h = { Range: 'npt=0.000-' };
      if (this.scale !== 1) h.Scale = this.scale.toFixed(3);
      await this.request('PLAY', this.base, h);
      this.report = setTimeout(() => this.log(`after 3 s: ${this.summary()}`), 3000);
      this.on.ready?.({ audio: Boolean(table) });
      this.keepalive = setInterval(() => this.request('GET_PARAMETER', this.base).catch(() => {}), 25000);
    } catch (e) {
      this.close(e.message, { fatal: Boolean(e.fatal) });
    }
  }

  async setup(uri, ch) {
    const s = await this.request('SETUP', uri, { Transport: `RTP/AVP/TCP;unicast;interleaved=${ch}-${ch + 1}` });
    this.session ||= (s.headers.session || '').split(';')[0];
    return Number(/interleaved=(\d+)/.exec(s.headers.transport || '')?.[1] ?? ch);
  }

  feed(data) {
    this.buf = this.buf.length ? Buffer.concat([this.buf, data]) : data;
    while (this.buf.length >= 4 && !this.closed) {
      if (this.buf[0] === 0x24) {
        const end = 4 + this.buf.readUInt16BE(2);
        if (this.buf.length < end) return;
        const ch = this.buf[1];
        this.count.channel[ch] = (this.count.channel[ch] || 0) + 1;
        const p = this.buf.subarray(4, end);
        this.buf = this.buf.subarray(end);
        if (ch === this.videoCh) this.rtp(p);
        else if (ch === this.audioCh) this.sound(p);
        else if (ch === this.videoCh + 1) this.rtcp(p);
        continue;
      }
      const split = this.buf.indexOf('\r\n\r\n');
      if (split < 0) {
        if (this.buf.length > 65536) throw new Error('Unexpected data from the recorder.');
        return;
      }
      const [first, ...lines] = this.buf.subarray(0, split).toString().split('\r\n');
      const headers = {};
      for (const l of lines) {
        const i = l.indexOf(':');
        if (i > 0) headers[l.slice(0, i).trim().toLowerCase()] ??= l.slice(i + 1).trim();
      }
      const end = split + 4 + Number(headers['content-length'] || 0);
      if (this.buf.length < end) return;
      const body = this.buf.subarray(split + 4, end).toString();
      this.buf = this.buf.subarray(end);
      if (!first.startsWith('RTSP/')) continue; // a request from the recorder
      const w = this.waiting.get(Number(headers.cseq));
      this.waiting.delete(Number(headers.cseq));
      w?.resolve({ status: Number(first.split(' ')[1]), headers, body });
    }
  }

  rtcp(p) {
    for (let i = 0; i + 4 <= p.length; i += 4 + p.readUInt16BE(i + 2) * 4) {
      if (p[i + 1] === 203 && this.playback) { // BYE
        this.flush();
        return this.close('End of recording.', { finished: true });
      }
    }
  }

  static body(p) {
    if (p.length < 12) return null;
    let off = 12 + (p[0] & 0x0f) * 4;
    if (p[0] & 0x10) off += 4 + p.readUInt16BE(off + 2) * 4;
    const end = p[0] & 0x20 ? p.length - p[p.length - 1] : p.length;
    return end > off ? p.subarray(off, end) : null;
  }

  sound(p) {
    const d = Rtsp.body(p);
    if (!d) return;
    const pcm = Buffer.alloc(d.length * 2);
    for (let i = 0; i < d.length; i++) pcm.writeInt16LE(this.table[d[i]], i * 2);
    this.on.audio?.(pcm);
  }

  rtp(p) {
    if (p.length < 12) return;
    this.count.payload[p[1] & 0x7f] = (this.count.payload[p[1] & 0x7f] || 0) + 1;
    // Recorders mix private data (type 112) into the video channel of recordings.
    if ((p[1] & 0x7f) !== this.videoType) return;
    const seq = p.readUInt16BE(2);
    const ts = p.readUInt32BE(4);
    if (this.seq !== undefined && seq !== ((this.seq + 1) & 0xffff)) { this.lost = true; this.count.gaps++; }
    this.seq = seq;
    if (this.ts !== undefined && ts !== this.ts) this.flush();
    this.ts = ts;
    const d = Rtsp.body(p);
    if (d) this.payload(d);
    if (p[1] & 0x80) this.flush();
  }

  payload(d) {
    const h265 = this.codec === 'H265';
    const type = nalType(this.codec, d);
    const head = h265 ? 2 : 1;
    if (type === (h265 ? 48 : 24)) {
      for (let i = head; i + 2 <= d.length;) {
        const n = d.readUInt16BE(i);
        this.nal(d.subarray(i + 2, i + 2 + n));
        i += 2 + n;
      }
    } else if (type === (h265 ? 49 : 28)) {
      const fu = d[head];
      if (fu & 0x80) {
        this.parts = [h265
          ? Buffer.from([(d[0] & 0x81) | ((fu & 0x3f) << 1), d[1]])
          : Buffer.from([(d[0] & 0xe0) | (fu & 0x1f)])];
      }
      if (!this.parts) return;
      this.parts.push(d.subarray(head + 1));
      if (fu & 0x40) {
        this.nal(Buffer.concat(this.parts));
        this.parts = null;
      }
    } else if (type < (h265 ? 48 : 24)) this.nal(d);
  }

  remember(n) {
    const name = n.length && setName(this.codec, nalType(this.codec, n));
    if (name) this.sets[name] = Buffer.from(n);
    return Boolean(name);
  }

  nal(n) {
    if (n.length) { const t = nalType(this.codec, n); this.count.nal[t] = (this.count.nal[t] || 0) + 1; }
    if (!n.length || this.remember(n)) return;
    const t = nalType(this.codec, n);
    if (!isPicture(this.codec, t)) return;
    if (isKey(this.codec, t)) this.key = true;
    this.nals.push(n);
  }

  flush() {
    const { nals, key, sets } = this;
    // Recordings come over TCP from disk, so nothing goes missing; some recorders
    // just number the packets with gaps. Only live video can really lose packets.
    const lost = this.lost && !this.playback;
    this.nals = [];
    this.key = false;
    this.parts = null;
    if (!nals.length || this.closed) return;
    // After a gap, wait for the next complete key frame rather than show smears.
    if (lost) this.needKey = true;
    this.lost = false;
    if (this.needKey !== false && (!key || lost)) { this.count.held++; return; }
    if (key) {
      if (!sets.sps || !sets.pps) return;
      this.needKey = false;
      const name = codecString(this.codec, sets.sps);
      if (name !== this.sentCodec) this.on.config(this.sentCodec = name);
    }
    const step = this.lastTs === undefined ? 0 : (this.ts - this.lastTs) | 0;
    this.time = (this.time || 0) + step;
    this.lastTs = this.ts;
    if (this.playback && this.scale === 1) this.measure(step);
    this.count.frames = this.frames = (this.frames || 0) + 1;
    const units = key ? [sets.vps, sets.sps, sets.pps, ...nals].filter(Boolean) : nals;
    this.on.frame(key, Math.round((this.time || 0) * 1e6 / this.clock), Buffer.concat(units.flatMap(n => [START, n])));
  }
}
