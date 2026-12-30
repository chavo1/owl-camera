// Client for the recorder's HTTP interface (ISAPI), with digest login.
import http from 'node:http';
import { createHash, randomBytes, randomUUID } from 'node:crypto';

const md5 = s => createHash('md5').update(s).digest('hex');
const unxml = s => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
export const xmlEscape = s => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
export const tag = (xml, name) => {
  const m = new RegExp(`<${name}(?:\\s[^>]*)?>([^<]*)</${name}>`).exec(xml);
  return m ? unxml(m[1].trim()) : '';
};
export const blocks = (xml, name) =>
  [...xml.matchAll(new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`, 'g'))].map(m => m[1]);

export class Recorder {
  constructor({ host, httpPort = 80, rtspPort = 554, user, pass }) {
    Object.assign(this, { host, httpPort, rtspPort, user, pass });
  }

  once(method, path, { body, auth, signal } = {}) {
    return new Promise((resolve, reject) => {
      const headers = {};
      if (auth) headers.Authorization = auth;
      if (body) {
        headers['Content-Type'] = 'application/xml';
        headers['Content-Length'] = Buffer.byteLength(body);
      }
      const req = http.request({ host: this.host, port: this.httpPort, method, path, headers, signal, agent: false }, resolve);
      req.setTimeout(20000, () => req.destroy(new Error('The recorder did not answer.')));
      req.on('error', e => reject(e.code ? new Error(`Cannot reach the recorder (${e.code}).`) : e));
      req.end(body);
    });
  }

  // Returns the response stream after logging in. One login attempt per call.
  async open(method, path, opts = {}) {
    let res = await this.once(method, path, opts);
    if (res.statusCode !== 401) return res;
    const c = [].concat(res.headers['www-authenticate'] || []).find(x => /^digest/i.test(x)) || '';
    res.resume();
    const get = k => new RegExp(`${k}="?([^",]*)"?`, 'i').exec(c)?.[1];
    const nonce = get('nonce');
    if (!nonce) throw new Error('This recorder uses a login method the app does not support.');
    const realm = get('realm') ?? '';
    const ha1 = md5(`${this.user}:${realm}:${this.pass}`);
    const ha2 = md5(`${method}:${path}`);
    let auth = `Digest username="${this.user}", realm="${realm}", nonce="${nonce}", uri="${path}"`;
    if (/qop=/.test(c)) {
      const cnonce = randomBytes(8).toString('hex');
      auth += `, qop=auth, nc=00000001, cnonce="${cnonce}", response="${md5(`${ha1}:${nonce}:00000001:${cnonce}:auth:${ha2}`)}"`;
    } else auth += `, response="${md5(`${ha1}:${nonce}:${ha2}`)}"`;
    const opaque = get('opaque');
    if (opaque !== undefined) auth += `, opaque="${opaque}"`;
    return this.once(method, path, { ...opts, auth });
  }

  async text(method, path, body) {
    const res = await this.open(method, path, { body });
    let out = '';
    res.setEncoding('utf8');
    for await (const c of res) out += c;
    if (res.statusCode === 401) {
      const wait = tag(out, 'unlockTime') || tag(out, 'retryLoginTime');
      const locked = /lock/i.test(tag(out, 'lockStatus')) && !/unlock/i.test(tag(out, 'lockStatus'));
      throw Object.assign(new Error(locked
        ? 'The recorder has locked this login after too many wrong passwords. Wait, then try again.'
        : `Wrong username or password.${wait ? ` ${wait} tries left before the recorder locks.` : ''}`), { auth: true });
    }
    if (res.statusCode >= 400) {
      const why = tag(out, 'subStatusCode') || tag(out, 'statusString');
      throw Object.assign(new Error(`The recorder refused the request (${res.statusCode}${why ? `, ${why}` : ''}).`), { status: res.statusCode });
    }
    return out;
  }

  async device() {
    const x = await this.text('GET', '/ISAPI/System/deviceInfo');
    return { name: tag(x, 'deviceName'), model: tag(x, 'model'), firmware: tag(x, 'firmwareVersion') };
  }

  async cameras() {
    const list = blocks(await this.text('GET', '/ISAPI/ContentMgmt/InputProxy/channels'), 'InputProxyChannel')
      .map(b => ({ id: Number(tag(b, 'id')), name: tag(b, 'name') || `Camera ${tag(b, 'id')}` }))
      .filter(c => c.id > 0);
    return list.length ? list : [{ id: 1, name: 'Camera 1' }];
  }

  async status() {
    const safe = p => this.text('GET', p).catch(() => '');
    const [disk, cams, time] = await Promise.all([
      safe('/ISAPI/ContentMgmt/Storage'), safe('/ISAPI/ContentMgmt/InputProxy/channels/status'), safe('/ISAPI/System/time'),
    ]);
    return {
      time: tag(time, 'localTime'),
      disks: blocks(disk, 'hdd').map(b => ({ name: tag(b, 'hddName'), status: tag(b, 'status'), capacity: Number(tag(b, 'capacity')), free: Number(tag(b, 'freeSpace')) })),
      cameras: blocks(cams, 'InputProxyChannelStatus').map(b => ({ id: Number(tag(b, 'id')), online: tag(b, 'online') === 'true' })),
    };
  }

  async month(track, year, month) {
    const x = await this.text('POST', `/ISAPI/ContentMgmt/record/tracks/${track}/dailyDistribution`,
      `<?xml version="1.0" encoding="utf-8"?><trackDailyParam><year>${year}</year><monthOfYear>${month}</monthOfYear></trackDailyParam>`);
    return blocks(x, 'day').filter(b => tag(b, 'record') === 'true').map(b => Number(tag(b, 'dayOfMonth')));
  }

  // Times are the recorder's own local clock, written with a Z as the recorder does.
  async clips(track, from, to) {
    const id = randomUUID().toUpperCase();
    const seen = new Map();
    for (let pos = 0, page = 0; page < 60; page++) {
      const x = await this.text('POST', '/ISAPI/ContentMgmt/search',
        `<?xml version="1.0" encoding="utf-8"?><CMSearchDescription><searchID>${id}</searchID>` +
        `<trackIDList><trackID>${track}</trackID></trackIDList><timeSpanList><timeSpan><startTime>${from}</startTime><endTime>${to}</endTime></timeSpan></timeSpanList>` +
        `<maxResults>40</maxResults><searchResultPostion>${pos}</searchResultPostion>` +
        '<metadataList><metadataDescriptor>//recordType.meta.std-cgi.com</metadataDescriptor></metadataList></CMSearchDescription>');
      const items = blocks(x, 'searchMatchItem');
      for (const b of items) {
        const start = tag(b, 'startTime'), end = tag(b, 'endTime');
        if (!start || !end) continue;
        const uri = tag(b, 'playbackURI');
        seen.set(start + end, { start, end, type: tag(b, 'metadataDescriptor').split('/').pop() || '', size: Number(/[?&]size=(\d+)/.exec(uri)?.[1] || 0) });
      }
      pos += items.length;
      if (!items.length || tag(x, 'responseStatusStrg') !== 'MORE') break;
    }
    return [...seen.values()].sort((a, b) => a.start < b.start ? -1 : 1);
  }

  async download(track, start, end, signal) {
    const compact = t => t.replace(/[-:]/g, '');
    const uri = `rtsp://${this.host}/Streaming/tracks/${track}?starttime=${compact(start)}&endtime=${compact(end)}`;
    const body = `<?xml version='1.0'?><downloadRequest><playbackURI>${xmlEscape(uri)}</playbackURI></downloadRequest>`;
    for (const method of ['GET', 'POST']) {
      const res = await this.open(method, '/ISAPI/ContentMgmt/download', { body, signal });
      if (res.statusCode === 200) return res;
      res.resume();
      if (method === 'POST') throw new Error(`The recorder refused the download (${res.statusCode}).`);
    }
  }

  // Calls onEvent for every alarm the recorder reports, until the signal aborts.
  async alerts(onEvent, signal) {
    const res = await this.open('GET', '/ISAPI/Event/notification/alertStream', { signal });
    if (res.statusCode !== 200) { res.resume(); throw new Error('This recorder does not share its alarms.'); }
    let buf = '';
    res.setEncoding('utf8');
    for await (const c of res) {
      buf += c;
      for (let end; (end = buf.indexOf('</EventNotificationAlert>')) >= 0;) {
        const x = buf.slice(0, end);
        buf = buf.slice(end + 25);
        onEvent({
          type: tag(x, 'eventType'), active: tag(x, 'eventState') === 'active', time: tag(x, 'dateTime'),
          channel: Number(tag(x, 'dynChannelID') || tag(x, 'channelID') || 0),
        });
      }
      if (buf.length > 1e6) buf = buf.slice(-1e5);
    }
  }
}
