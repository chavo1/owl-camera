// A pretend recorder for tests: login "demo" / "demo". POST a clip (JSON list of
// base64 Annex B pictures, 25 per second) to /clip first; GET /log shows what was asked of it.
// FAKE_SILENT=1: recordings end in silence, as on real recorders. FAKE_SILENT=clip: also after each clip.
import net from 'node:net';
import http from 'node:http';
import { createHash } from 'node:crypto';
import { splitAnnexB } from '../src/remux.mjs';

const md5 = s => createHash('md5').update(s).digest('hex');
let clip = [];
const log = [], alarms = new Set();
const today = new Date(Date.now() - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 10);
const at = t => `${today}T${t}Z`;
const CLIPS = [['01:00:00', '01:00:08', 'motion'], ['01:00:20', '01:00:26', 'motion'], ['09:30:00', '09:45:00', 'timing'], ['13:10:00', '13:10:40', 'LineDetection'],
  ['14:00:00', '14:00:06', 'motion'], ['14:00:06', '14:00:10', 'timing'], ['14:00:10', '14:00:16', 'motion'], ['14:00:30', '14:00:35', 'motion']];
const settings = {
  color: '<Color><brightnessLevel>50</brightnessLevel><contrastLevel>50</contrastLevel><saturationLevel>50</saturationLevel></Color>',
  motion: '<MotionDetection><enabled>true</enabled><MotionDetectionLayout><sensitivityLevel>40</sensitivityLevel><layout><gridMap>ff</gridMap></layout></MotionDetectionLayout></MotionDetection>',
  video: '<StreamingChannel><id>101</id><Video><videoCodecType>H.264</videoCodecType><videoQualityControlType>vbr</videoQualityControlType><vbrUpperCap>4096</vbrUpperCap><maxFrameRate>2500</maxFrameRate></Video></StreamingChannel>',
};

function programStream(seconds) {
  const out = [Buffer.concat([Buffer.from('IMKH'), Buffer.alloc(36)])];
  for (let i = 0; i < seconds * 25; i++) {
    const pts = 90000 + i * 3600;
    if (i % 25 === 0) out.push(Buffer.from([0, 0, 1, 0xba, 0x44, 0, 4, 0, 4, 1, 0, 0, 3, 0xfe, 0xff, 0xff, 0, 0, 0, i]),
      Buffer.from([0, 0, 1, 0xbc, 0, 14, 0xe1, 0xff, 0, 0, 0, 4, 0x1b, 0xe0, 0, 0, 0, 0, 0, 0]));
    const d = clip[i % clip.length];
    for (let o = 0; o < d.length; o += 60000) {
      const part = d.subarray(o, o + 60000), h = Buffer.from([0, 0, 1, 0xe0, 0, 0, 0x8c, 0x80, 5, 0x21 | (pts >>> 29 & 14), 0, 0, 0, 0]);
      h.writeUInt16BE((pts >>> 15 & 0x7fff) << 1 | 1, 10); h.writeUInt16BE((pts & 0x7fff) << 1 | 1, 12); h.writeUInt16BE(part.length + 8, 4);
      out.push(h, part);
    }
  }
  return Buffer.concat(out);
}

http.createServer(async (q, r) => {
  let b = '';
  for await (const c of q) b += c;
  r.setHeader('Access-Control-Allow-Origin', '*');
  if (q.url === '/clip') { if (b) clip = JSON.parse(b).map(f => Buffer.from(f, 'base64')); return r.end(`${clip.length} pictures`); }
  if (q.url === '/log') return r.end(JSON.stringify(log));
  if (q.url === '/alarm') { for (const a of alarms) a.write(`--boundary\r\nContent-Type: application/xml\r\n\r\n<EventNotificationAlert version="2.0"><channelID>1</channelID><dateTime>${today}T10:11:12+02:00</dateTime><eventType>VMD</eventType><eventState>active</eventState></EventNotificationAlert>\r\n`); return r.end(); }
  const a = q.headers.authorization || '', f = k => new RegExp(`${k}="?([^",]+)`).exec(a)?.[1];
  if (f('response') !== md5(`${md5('demo:rec:demo')}:n1:${f('nc')}:${f('cnonce')}:auth:${md5(`${q.method}:${q.url}`)}`)) {
    if (a) log.push('bad login');
    r.writeHead(401, { 'WWW-Authenticate': 'Digest realm="rec", domain="::", qop="auth", nonce="n1", opaque="", algorithm="MD5", stale="FALSE"' });
    return r.end('<userCheck><statusValue>401</statusValue><lockStatus>unlock</lockStatus><retryLoginTime>4</retryLoginTime></userCheck>');
  }
  const send = x => r.end(`<?xml version="1.0" encoding="UTF-8"?>\n${x}`), u = q.url;
  if (q.method === 'PUT') {
    log.push(`${u} ${b.replace(/<\?xml[^>]*>/, '')}`);
    if (u.endsWith('/color')) settings.color = b;
    if (u.endsWith('/motionDetection')) settings.motion = b;
    if (u.endsWith('/channels/101')) settings.video = b;
    return send('<ResponseStatus><statusCode>1</statusCode></ResponseStatus>');
  }
  if (u.endsWith('/deviceInfo')) return send('<DeviceInfo version="1.0"><deviceName>Test</deviceName><model>FAKE-1</model><firmwareVersion>V1</firmwareVersion></DeviceInfo>');
  if (u.endsWith('/InputProxy/channels')) return send('<InputProxyChannelList size="1"><InputProxyChannel version="1.0"><id>1</id><name>Barn &amp; owl</name></InputProxyChannel></InputProxyChannelList>');
  if (u.endsWith('/channels/status')) return send('<L><InputProxyChannelStatus><id>1</id><online>true</online></InputProxyChannelStatus></L>');
  if (u.endsWith('/Storage')) return send('<storage><hddList><hdd><id>1</id><hddName>hdd1</hddName><status>ok</status><capacity>953869</capacity><freeSpace>923648</freeSpace></hdd></hddList></storage>');
  if (u.endsWith('/System/time')) return send(`<Time><timeMode>NTP</timeMode><localTime>${today}T10:00:00+02:00</localTime></Time>`);
  if (u.endsWith('/PTZCtrlProxy/channels')) return send('<PTZChannelList></PTZChannelList>');
  if (u.endsWith('/presets')) return send('<PTZPresetList><PTZPreset><enabled>true</enabled><id>2</id><presetName>Nest</presetName></PTZPreset></PTZPresetList>');
  if (u.endsWith('/ImageProxy/channels/1')) return send(`<ImageChannel><id>1</id>${settings.color.replace(/<\?xml[^>]*>/, '')}</ImageChannel>`);
  if (u.endsWith('/motionDetection')) return send(settings.motion.replace(/<\?xml[^>]*>/, ''));
  if (u.endsWith('/channels/101')) return send(settings.video.replace(/<\?xml[^>]*>\s*/, ''));
  if (u.endsWith('/channels/101/capabilities')) return send('<S><videoCodecType opt="H.264,H.265">H.264</videoCodecType><vbrUpperCap min="32" max="8192">4096</vbrUpperCap><maxFrameRate opt="2500,2000,0">2500</maxFrameRate></S>');
  if (u.endsWith('/dailyDistribution')) return send(`<trackDailyDistribution><dayList>${[...Array(28)].map((_, i) => `<day><id>${i + 1}</id><dayOfMonth>${i + 1}</dayOfMonth><record>${i > 8}</record></day>`).join('')}</dayList></trackDailyDistribution>`);
  if (u.endsWith('/search')) {
    const pos = Number(/Postion>(\d+)/.exec(b)[1]), pic = b.includes('<trackID>103'), all = pic ? (b.includes('/motion<') ? CLIPS.slice(0, 2) : []) : CLIPS;
    const page = all.slice(pos, pos + 3); // small pages, to test asking for more
    return send(`<CMSearchResult version="1.0"><responseStatusStrg>${pos + 3 < all.length ? 'MORE' : all.length ? 'OK' : 'NO MATCHES'}</responseStatusStrg><matchList>${page.map(([s, e, t]) =>
      `<searchMatchItem><timeSpan><startTime>${at(s)}</startTime><endTime>${at(e)}</endTime></timeSpan><mediaSegmentDescriptor><playbackURI>${pic ? 'http://10.0.0.1/ISAPI/ContentMgmt/StreamingProxy/channels/103/picture/a?name=1&amp;size=9' : `rtsp://10.0.0.1/Streaming/tracks/101/?starttime=1&amp;name=x&amp;size=400000`}</playbackURI></mediaSegmentDescriptor><metadataMatches><metadataDescriptor>recordType.meta.hikvision.com/${t}</metadataDescriptor></metadataMatches></searchMatchItem>`).join('')}</matchList></CMSearchResult>`);
  }
  if (u.includes('/picture/a')) { r.setHeader('Content-Type', 'image/jpeg'); return r.end(Buffer.from('R0lGODlhAQABAIAAAP8AAP///yH5BAAAAAAALAAAAAABAAEAAAICRAEAOw==', 'base64')); }
  if (u.endsWith('/download')) { log.push(`download ${/<playbackURI>([^<]*)/.exec(b)[1]}`); const d = programStream(6); r.setHeader('Content-Length', d.length); return r.end(d); }
  if (u.endsWith('/alertStream')) { r.writeHead(200, { 'Content-Type': 'multipart/mixed; boundary=boundary' }); alarms.add(r); r.on('close', () => alarms.delete(r)); return r.write('\r\n'); }
  r.statusCode = 403; send('<ResponseStatus><statusCode>4</statusCode><subStatusCode>notSupport</subStatusCode></ResponseStatus>');
}).listen(Number(process.env.FAKE_HTTP || 5541), '127.0.0.1');

net.createServer(s => {
  let timer, uri = '';
  s.on('error', () => {}); s.on('close', () => clearInterval(timer));
  s.on('data', d => {
    for (const x of d.toString('latin1').split('\r\n\r\n').filter(Boolean)) {
      const [m, u] = x.split(' '), c = /CSeq: (\d+)/.exec(x)?.[1], a = /response="(\w+)"/.exec(x)?.[1];
      const say = (st, h = '', b = '') => s.write(`RTSP/1.0 ${st}\r\nCSeq: ${c}\r\n${h}${b ? `Content-Length: ${b.length}\r\n` : ''}\r\n${b}`);
      if (a !== md5(`${md5('demo:r:demo')}:n1:${md5(`${m}:${u}`)}`)) { say('401 Unauthorized', 'WWW-Authenticate: Digest realm="r", nonce="n1", algorithm="MD5"\r\n'); continue; }
      if (m === 'DESCRIBE') { uri = u; log.push(`play ${u.replace(/^rtsp:\/\/[^/]+/, '')}`); say('200 OK', '', 'v=0\r\nm=video 0 RTP/AVP 96\r\na=control:rtsp://x/trackID=1\r\na=rtpmap:96 H264/90000\r\nm=audio 0 RTP/AVP 0\r\na=control:rtsp://x/trackID=2\r\n'); continue; }
      if (m === 'SETUP') { const t = /interleaved=[\d-]+/.exec(x)[0]; say('200 OK', `Session: 77;timeout=60\r\nTransport: RTP/AVP/TCP;unicast;${t}\r\n`); continue; }
      say('200 OK');
      if (m === 'TEARDOWN') { clearInterval(timer); s.end(); }
      if (m !== 'PLAY') continue;
      const scale = Number(/Scale: ([\d.]+)/.exec(x)?.[1] || 1), span = /starttime=(\w+)&endtime=(\w+)/.exec(uri);
      const ms = t => Date.parse(t.replace(/(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)/, '$1-$2-$3T$4:$5:$6'));
      const silent = process.env.FAKE_SILENT, from = span && ms(span[1]);
      const until = span && Math.min(ms(span[2]), ...(silent === 'clip' ? CLIPS.map(c => Date.parse(at(c[1]))).filter(e => e > from) : []));
      const total = span ? (until - from) / 40 : Infinity;
      let i = 0, q = 65500, aq = 0;
      const pkt = (ch, pt, seq, p, mk, ts) => { const h = Buffer.alloc(16); h[0] = 36; h[1] = ch; h.writeUInt16BE(12 + p.length, 2); h[4] = 128; h[5] = pt | (mk ? 128 : 0); h.writeUInt16BE(seq & 65535, 6); h.writeUInt32BE(ts >>> 0, 8); s.write(Buffer.concat([h, p])); };
      if (!clip.length) { s.end(); continue; }
      timer = setInterval(() => {
        if (i >= total) { clearInterval(timer); if (!silent) s.write(Buffer.from([36, 1, 0, 8, 0x81, 203, 0, 1, 0, 0, 0, 0])); return; }
        const ts = 4294960000 + i * 3600, ns = [...splitAnnexB(clip[i++ % clip.length])];
        ns.forEach((n, k) => {
          const l = k === ns.length - 1;
          if (n.length < 900) return pkt(0, 96, q++, n, l, ts);
          for (let o = 1; o < n.length; o += 900) { if (process.env.FAKE_GAPS && span) { q++; pkt(0, 112, 7, Buffer.alloc(40, 9), true, ts + 5); } const e = o + 900 >= n.length; pkt(0, 96, q++, Buffer.concat([Buffer.from([(n[0] & 0xe0) | 28, (o === 1 ? 128 : 0) | (e ? 64 : 0) | (n[0] & 31)]), n.subarray(o, o + 900)]), l && e, ts); }
        });
        if (scale === 1) pkt(2, 0, aq++, Buffer.alloc(320, 0xff), false, i * 320);
        if (process.env.FAKE_GAPS) q += 1; // recordings whose video packets are not numbered in sequence
      }, 40 / scale);
    }
  });
}).listen(Number(process.env.FAKE_RTSP || 5540), '127.0.0.1');
