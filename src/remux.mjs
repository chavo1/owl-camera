// Turns the recorder's download format (MPEG program stream) into a standard
// MP4 that QuickTime can open. The picture is copied, not re-encoded. No sound.
import { open } from 'node:fs/promises';
import { nalType, isKey, isPicture, setName, unescape } from './rtsp.mjs';

const u16 = n => { const b = Buffer.alloc(2); b.writeUInt16BE(n); return b; };
const u32 = n => { const b = Buffer.alloc(4); b.writeUInt32BE(n >>> 0); return b; };
const box = (type, ...parts) => {
  const body = Buffer.concat(parts);
  return Buffer.concat([u32(body.length + 8), Buffer.from(type), body]);
};
const table = (n, write, size) => { const b = Buffer.alloc(n * size); for (let i = 0; i < n; i++) write(b, i); return b; };

class Bits {
  constructor(b) { this.b = b; this.i = 0; }
  u(n) { let v = 0; while (n--) { v = v * 2 + ((this.b[this.i >> 3] >> (7 - (this.i & 7))) & 1); this.i++; } return v; }
  ue() { let z = 0; while (!this.u(1)) if (++z > 31) throw new Error('bad video header'); return 2 ** z - 1 + this.u(z); }
  se() { const k = this.ue(); return k & 1 ? (k + 1) / 2 : -k / 2; }
}

export function pictureSize(codec, sps) {
  const raw = unescape(sps);
  if (codec === 'H265') {
    const r = new Bits(raw);
    r.u(16); r.u(4);
    const layers = r.u(3); r.u(1);
    r.u(96);
    const p = [], l = [];
    for (let i = 0; i < layers; i++) { p.push(r.u(1)); l.push(r.u(1)); }
    if (layers) for (let i = layers; i < 8; i++) r.u(2);
    for (let i = 0; i < layers; i++) { if (p[i]) r.u(88); if (l[i]) r.u(8); }
    r.ue();
    const chroma = r.ue();
    if (chroma === 3) r.u(1);
    let w = r.ue(), h = r.ue();
    if (r.u(1)) {
      const [a, b, c, d] = [r.ue(), r.ue(), r.ue(), r.ue()];
      w -= (a + b) * (chroma === 1 || chroma === 2 ? 2 : 1);
      h -= (c + d) * (chroma === 1 ? 2 : 1);
    }
    return { w, h, chroma, luma: r.ue(), chromaDepth: r.ue(), layers };
  }
  const r = new Bits(raw);
  r.u(8);
  const profile = r.u(8); r.u(16); r.ue();
  let chroma = 1;
  if ([100, 110, 122, 244, 44, 83, 86, 118, 128].includes(profile)) {
    chroma = r.ue();
    if (chroma === 3) r.u(1);
    r.ue(); r.ue(); r.u(1);
    if (r.u(1)) for (let i = 0; i < (chroma === 3 ? 12 : 8); i++) if (r.u(1)) {
      for (let j = 0, last = 8, next = 8; j < (i < 6 ? 16 : 64); j++) {
        if (next) next = (last + r.se() + 256) % 256;
        last = next || last;
      }
    }
  }
  r.ue();
  const poc = r.ue();
  if (poc === 0) r.ue();
  else if (poc === 1) { r.u(1); r.se(); r.se(); for (let n = r.ue(); n--;) r.se(); }
  r.ue(); r.u(1);
  let w = (r.ue() + 1) * 16;
  const units = r.ue() + 1, frameOnly = r.u(1);
  let h = units * 16 * (2 - frameOnly);
  if (!frameOnly) r.u(1);
  r.u(1);
  if (r.u(1)) {
    const [a, b, c, d] = [r.ue(), r.ue(), r.ue(), r.ue()];
    w -= (a + b) * (chroma === 1 || chroma === 2 ? 2 : 1);
    h -= (c + d) * (chroma === 1 ? 2 : 1) * (2 - frameOnly);
  }
  return { w, h };
}

function sampleEntry(codec, s, size) {
  const visual = Buffer.concat([Buffer.alloc(6), u16(1), Buffer.alloc(16), u16(size.w), u16(size.h),
    u32(0x480000), u32(0x480000), u32(0), u16(1), Buffer.alloc(32), u16(24), u16(0xffff)]);
  if (codec === 'H264') {
    return box('avc1', visual, box('avcC', Buffer.from([1, s.sps[1], s.sps[2], s.sps[3], 0xff, 0xe1]),
      u16(s.sps.length), s.sps, Buffer.from([1]), u16(s.pps.length), s.pps));
  }
  const ptl = unescape(s.sps, 15).subarray(3, 15);
  const arrays = [[32, s.vps], [33, s.sps], [34, s.pps]].filter(a => a[1]);
  return box('hvc1', visual, box('hvcC', Buffer.from([1]), ptl, Buffer.from([0xf0, 0, 0xfc, 0xfc | size.chroma,
    0xf8 | size.luma, 0xf8 | size.chromaDepth, 0, 0, ((size.layers + 1) << 3) | 4 | 3, arrays.length]),
  ...arrays.map(([t, n]) => Buffer.concat([Buffer.from([0x80 | t]), u16(1), u16(n.length), n]))));
}

export function* splitAnnexB(b) {
  let from = -1;
  for (let i = b.indexOf('\x00\x00\x01', 0, 'latin1'); i >= 0;) {
    if (from >= 0) yield b.subarray(from, i > from && b[i - 1] === 0 ? i - 1 : i);
    from = i + 3;
    i = b.indexOf('\x00\x00\x01', from, 'latin1');
  }
  if (from >= 0 && from < b.length) yield b.subarray(from);
}

class Mp4Writer {
  async create(path) {
    this.f = await open(path, 'wx');
    this.head = box('ftyp', Buffer.from('isom'), u32(512), Buffer.from('isomiso2avc1mp41'));
    this.pos = this.head.length + 16;
    this.samples = [];
    await this.f.write(Buffer.concat([this.head, Buffer.alloc(16)]));
  }
  async add(nals, pts, key) {
    const data = Buffer.concat(nals.flatMap(n => [u32(n.length), n]));
    await this.f.write(data);
    this.samples.push({ pos: this.pos, size: data.length, pts, key });
    this.pos += data.length;
  }
  async finish(codec, sets) {
    const s = this.samples, n = s.length;
    if (!n || !sets.sps || !sets.pps) throw new Error('The download contained no video.');
    const size = pictureSize(codec, sets.sps);
    const deltas = s.map((x, i) => i + 1 < n ? x.next : 0);
    deltas[n - 1] = n > 1 ? deltas[n - 2] : 3600;
    const total = deltas.reduce((a, b) => a + b, 0);
    const keys = s.flatMap((x, i) => x.key ? [i + 1] : []);
    const stbl = box('stbl',
      box('stsd', u32(0), u32(1), sampleEntry(codec, sets, size)),
      box('stts', u32(0), u32(n), table(n, (b, i) => { b.writeUInt32BE(1, i * 8); b.writeUInt32BE(deltas[i], i * 8 + 4); }, 8)),
      box('stss', u32(0), u32(keys.length), table(keys.length, (b, i) => b.writeUInt32BE(keys[i], i * 4), 4)),
      box('stsc', u32(0), u32(1), u32(1), u32(1), u32(1)),
      box('stsz', u32(0), u32(0), u32(n), table(n, (b, i) => b.writeUInt32BE(s[i].size, i * 4), 4)),
      box('co64', u32(0), u32(n), table(n, (b, i) => b.writeBigUInt64BE(BigInt(s[i].pos), i * 8), 8)));
    const matrix = Buffer.concat([0x10000, 0, 0, 0, 0x10000, 0, 0, 0, 0x40000000].map(u32));
    const ms = Math.round(total / 90);
    await this.f.write(box('moov',
      box('mvhd', u32(0), u32(0), u32(0), u32(1000), u32(ms), u32(0x10000), u16(0x100), Buffer.alloc(10), matrix, Buffer.alloc(24), u32(2)),
      box('trak',
        box('tkhd', u32(3), u32(0), u32(0), u32(1), u32(0), u32(ms), Buffer.alloc(16), matrix, u32(size.w * 65536), u32(size.h * 65536)),
        box('mdia',
          box('mdhd', u32(0), u32(0), u32(0), u32(90000), u32(total), u16(0x55c4), u16(0)),
          box('hdlr', u32(0), u32(0), Buffer.from('vide'), Buffer.alloc(12), Buffer.from('Video\0')),
          box('minf', box('vmhd', u32(1), Buffer.alloc(8)),
            box('dinf', box('dref', u32(0), u32(1), box('url ', u32(1)))), stbl)))));
    const mdat = Buffer.alloc(16);
    mdat.writeUInt32BE(1, 0); mdat.write('mdat', 4); mdat.writeBigUInt64BE(BigInt(this.pos - this.head.length), 8);
    await this.f.write(mdat, 0, 16, this.head.length);
    await this.f.close();
    return { frames: n, seconds: total / 90000, width: size.w, height: size.h };
  }
}

export async function saveAsMp4(source, path, onBytes = () => {}) {
  const out = new Mp4Writer();
  await out.create(path);
  let buf = Buffer.alloc(0), codec = '', pts = null, es = [], sets = {}, started = false;

  const flush = async () => {
    if (!es.length) return;
    const nals = [];
    let key = false;
    const data = Buffer.concat(es);
    es = [];
    if (!codec) {
      // No stream map seen: 0x67 / 0x40 are the first header bytes of H.264 / H.265.
      const first = splitAnnexB(data).next().value;
      codec = first && (first[0] === 0x40 || first[0] === 0x42) ? 'H265' : 'H264';
    }
    for (const n of splitAnnexB(data)) {
      if (!n.length) continue;
      const t = nalType(codec, n), name = setName(codec, t);
      if (name) { sets[name] ??= Buffer.from(n); continue; }
      if (!isPicture(codec, t)) continue;
      key ||= isKey(codec, t);
      nals.push(n);
    }
    started ||= key;
    if (!nals.length || !started) return;
    const last = out.samples.at(-1);
    if (last) {
      // Clamp breaks in the clock so one odd stamp cannot stretch the clip.
      const d = pts - last.pts;
      last.next = d > 0 && d < 90000 * 10 ? d : 3600;
    }
    await out.add(nals, pts, key);
  };

  try {
    for await (const chunk of source) {
      onBytes(chunk.length);
      buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
      let p = 0;
      for (;;) {
        if (buf.length - p < 6) break;
        if (buf[p] || buf[p + 1] || buf[p + 2] !== 1 || buf[p + 3] < 0xb9) {
          const next = buf.indexOf('\x00\x00\x01', p + 1, 'latin1');
          if (next < 0) { p = Math.max(p, buf.length - 3); break; }
          p = next;
          continue;
        }
        const id = buf[p + 3];
        if (id === 0xb9) { p += 4; continue; }
        if (id === 0xba) {
          if (buf.length - p < 14) break;
          p += 14 + (buf[p + 13] & 7);
          continue;
        }
        const end = p + 6 + buf.readUInt16BE(p + 4);
        if (buf.length < end) break;
        const d = buf.subarray(p, end);
        p = end;
        if (id === 0xbc && d.length > 12) {
          let q = 10 + d.readUInt16BE(8);
          const stop = Math.min(d.length - 4, q + 2 + d.readUInt16BE(q));
          for (q += 2; q + 4 <= stop; q += 4 + d.readUInt16BE(q + 2)) {
            if ((d[q + 1] & 0xf0) === 0xe0) codec = d[q] === 0x24 ? 'H265' : d[q] === 0x1b ? 'H264' : codec;
          }
        } else if ((id & 0xf0) === 0xe0 && d.length > 9) {
          if (d[7] & 0x80 && d.length >= 14) {
            const t = (d[9] >> 1 & 7) * 2 ** 30 + (d.readUInt16BE(10) >> 1) * 2 ** 15 + (d.readUInt16BE(12) >> 1);
            if (pts !== null && t !== pts) await flush();
            pts = t;
          }
          es.push(Buffer.from(d.subarray(9 + d[8])));
        }
      }
      buf = buf.subarray(p);
    }
    await flush();
    return await out.finish(codec, sets);
  } catch (e) {
    await out.f.close().catch(() => {});
    throw e;
  }
}
