// Camera movement, stored pictures and recorder settings.
import { randomUUID } from 'node:crypto';
import { tag, blocks, xmlEscape } from './isapi.mjs';

const HEAD = '<?xml version="1.0" encoding="UTF-8"?>';
const int = (v, min, max) => {
  const n = Number(v);
  if (!Number.isInteger(n) || n < min || n > max) throw Object.assign(new Error('That value is out of range.'), { bad: true });
  return n;
};

// IP cameras are controlled through the recorder's proxy; older analogue ones directly.
async function either(rec, method, paths, body) {
  let first;
  for (const p of paths) {
    try { return await rec.text(method, p, body); } catch (e) {
      if (e.auth || !e.status) throw e;
      first ??= e;
    }
  }
  throw first;
}
const ptz = (c, rest) => [`/ISAPI/ContentMgmt/PTZCtrlProxy/channels/${c}/${rest}`, `/ISAPI/PTZCtrl/channels/${c}/${rest}`];
const lens = (c, what) => [`/ISAPI/ContentMgmt/InputProxy/channels/${c}/video/${what}`, `/ISAPI/System/Video/inputs/channels/${c}/${what}`];

// True if the recorder lists this camera as one that can move.
export async function canMove(rec, c) {
  const x = await rec.text('GET', '/ISAPI/ContentMgmt/PTZCtrlProxy/channels').catch(() => '');
  return blocks(x, 'PTZChannel').some(b => Number(tag(b, 'videoInputID') || tag(b, 'id')) === c);
}

export async function presets(rec, c) {
  const x = await either(rec, 'GET', ptz(c, 'presets')).catch(() => '');
  return blocks(x, 'PTZPreset').filter(b => tag(b, 'enabled') !== 'false')
    .map(b => ({ id: Number(tag(b, 'id')), name: tag(b, 'presetName') })).filter(p => p.id);
}

export async function command(rec, c, q) {
  const send = (paths, body) => either(rec, 'PUT', paths, body && HEAD + body);
  const speed = k => int(q[k] ?? 0, -100, 100);
  switch (q.action) {
    case 'move': return send(ptz(c, 'continuous'), `<PTZData><pan>${speed('pan')}</pan><tilt>${speed('tilt')}</tilt></PTZData>`);
    case 'zoom': return send(ptz(c, 'continuous'), `<PTZData><zoom>${speed('speed')}</zoom></PTZData>`);
    case 'focus': return send(lens(c, 'focus'), `<FocusData><focus>${speed('speed')}</focus></FocusData>`);
    case 'iris': return send(lens(c, 'iris'), `<IrisData><iris>${speed('speed')}</iris></IrisData>`);
    case 'scan': return send(ptz(c, 'autoPan'), `<autoPanData><autoPan>${speed('speed')}</autoPan></autoPanData>`);
    case 'autofocus': return send([`/ISAPI/PTZCtrl/channels/${c}/onepushfoucs/start`]);
    case 'lensreset': return send([`/ISAPI/PTZCtrl/channels/${c}/onepushfoucs/reset`]);
    case 'light': case 'wiper': return send(ptz(c, 'auxcontrols/1'),
      `<PTZAux><id>1</id><type>${q.action.toUpperCase()}</type><status>${q.on ? 'on' : 'off'}</status></PTZAux>`);
    case 'goto': return send(ptz(c, `presets/${int(q.id, 1, 255)}/goto`));
    case 'savepreset': {
      const id = int(q.id, 1, 255);
      return send(ptz(c, `presets/${id}`), `<PTZPreset version="1.0" xmlns="urn:psialliance-org"><id>${id}</id><presetName>Preset ${id}</presetName></PTZPreset>`);
    }
    case 'patrol': return send(ptz(c, `patrols/${int(q.id, 1, 8)}/${q.on ? 'start' : 'stop'}`));
    case 'area': {
      const p = ['x1', 'y1', 'x2', 'y2'].map(k => int(q[k], 0, 255));
      return send([`/ISAPI/ContentMgmt/PTZCtrlProxy/channels/${c}/position3D`],
        `<Position3D><StartPoint><positionX>${p[0]}</positionX><positionY>${p[1]}</positionY></StartPoint><EndPoint><positionX>${p[2]}</positionX><positionY>${p[3]}</positionY></EndPoint></Position3D>`);
    }
  }
  throw Object.assign(new Error('Unknown camera command.'), { bad: true });
}

// The recorder searches stored pictures one kind at a time.
export async function pictures(rec, c, from, to) {
  const found = new Map();
  let error, worked;
  for (const kind of ['timing', 'motion', 'alarm', 'LineDetection', 'FieldDetection']) {
    try {
      for (const p of await picturesOf(kind, rec, c, from, to)) found.set(p.path, p);
      worked = true;
    } catch (e) {
      if (!e.status) throw e;
      error ??= e;
    }
  }
  if (!worked) throw error;
  return [...found.values()].sort((a, b) => a.time < b.time ? -1 : 1);
}

async function picturesOf(kind, rec, c, from, to) {
  const id = randomUUID().toUpperCase(), out = [];
  for (let pos = 0, page = 0; page < 25; page++) {
    const x = await rec.text('POST', '/ISAPI/ContentMgmt/search', HEAD +
      `<CMSearchDescription><searchID>${id}</searchID><trackIDList><trackID>${c}03</trackID></trackIDList>` +
      `<timeSpanList><timeSpan><startTime>${from}</startTime><endTime>${to}</endTime></timeSpan></timeSpanList>` +
      '<contentTypeList><contentType>metadata</contentType></contentTypeList>' +
      `<maxResults>40</maxResults><searchResultPostion>${pos}</searchResultPostion>` +
      `<metadataList><metadataDescriptor>//recordType.meta.std-cgi.com/${kind}</metadataDescriptor></metadataList></CMSearchDescription>`);
    const items = blocks(x, 'searchMatchItem');
    for (const b of items) {
      const uri = tag(b, 'playbackURI'), at = uri.lastIndexOf('/picture');
      const path = uri.startsWith('/') ? uri : at >= 0 && !/^https?:\/\/[^/]+\/ISAPI/i.test(uri) ? uri.slice(at) : uri.replace(/^\w+:\/\/[^/]+/, '');
      if (path.startsWith('/')) out.push({ time: tag(b, 'startTime'), path });
    }
    pos += items.length;
    if (!items.length || tag(x, 'responseStatusStrg') !== 'MORE') break;
  }
  return out;
}

// Each setting page: where it lives and which fields may be changed.
const video = n => ({
  paths: c => [`/ISAPI/Streaming/channels/${c}0${n}`],
  caps: c => `/ISAPI/Streaming/channels/${c}0${n}/capabilities`,
  fields: { videoCodecType: 'choice', videoQualityControlType: 'choice', vbrUpperCap: [32, 16384], constantBitRate: [32, 16384], maxFrameRate: [0, 6000], GovLength: [1, 400] },
});
const PAGES = {
  main: video(1),
  sub: video(2),
  image: {
    paths: c => [`/ISAPI/ContentMgmt/ImageProxy/channels/${c}`, `/ISAPI/Image/channels/${c}`],
    write: '/color', block: 'Color',
    fields: { brightnessLevel: [0, 100], contrastLevel: [0, 100], saturationLevel: [0, 100], hueLevel: [0, 100] },
  },
  motion: {
    paths: c => [`/ISAPI/ContentMgmt/InputProxy/channels/${c}/video/motionDetection`, `/ISAPI/System/Video/inputs/channels/${c}/motionDetection`],
    fields: { enabled: 'bool', sensitivityLevel: [0, 100] },
  },
};

async function load(rec, page, c) {
  const p = PAGES[page];
  if (!p) throw Object.assign(new Error('Unknown settings page.'), { bad: true });
  let first;
  for (const path of p.paths(c)) {
    try {
      let xml = await rec.text('GET', path);
      if (p.block) xml = new RegExp(`<${p.block}(?:\\s[^>]*)?>[\\s\\S]*?</${p.block}>`).exec(xml)?.[0] || '';
      if (xml) return { p, path, xml };
    } catch (e) {
      if (!e.status) throw e;
      first ??= e;
    }
  }
  throw first || new Error('This recorder does not offer these settings.');
}

export async function readSettings(rec, page, c) {
  const { p, xml } = await load(rec, page, c);
  const caps = p.caps ? await rec.text('GET', p.caps(c)).catch(() => '') : '';
  const out = {};
  for (const [k, type] of Object.entries(p.fields)) {
    if (!new RegExp(`<${k}[\\s>]`).test(xml)) continue;
    const limits = new RegExp(`<${k}\\s([^>]*)>`).exec(caps)?.[1] || '';
    const opt = /opt="([^"]*)"/.exec(limits)?.[1];
    const min = /min="(\d+)"/.exec(limits)?.[1], max = /max="(\d+)"/.exec(limits)?.[1];
    const f = out[k] = { value: tag(xml, k), type: Array.isArray(type) ? 'number' : type };
    if (opt) f.options = opt.split(',').map(s => s.trim()).filter(Boolean);
    if (Array.isArray(type)) [f.min, f.max] = [Number(min ?? type[0]), Number(max ?? type[1])];
    if (type === 'choice') f.options ??= [f.value];
  }
  if (!Object.keys(out).length) throw new Error('This recorder does not offer these settings.');
  return out;
}

// Re-reads the page and changes only the given fields, so nothing else is lost.
export async function writeSettings(rec, page, c, values) {
  const allowed = await readSettings(rec, page, c);
  let { p, path, xml } = await load(rec, page, c);
  for (const [k, v] of Object.entries(values)) {
    const f = Object.hasOwn(allowed, k) && allowed[k];
    const ok = f && (f.type === 'bool' ? ['true', 'false'].includes(v)
      : f.options ? f.options.includes(v) : /^\d+$/.test(v) && Number(v) >= f.min && Number(v) <= f.max);
    if (!ok) throw Object.assign(new Error(`The recorder does not allow that value for ${k}.`), { bad: true });
    xml = xml.replace(new RegExp(`(<${k}(?:\\s[^>]*)?>)[^<]*`), (_, open) => open + xmlEscape(v));
  }
  await rec.text('PUT', path + (p.write || ''), xml.startsWith('<?xml') ? xml : HEAD + xml);
}

export async function setClock(rec, now = new Date()) {
  const xml = await rec.text('GET', '/ISAPI/System/time');
  const old = tag(xml, 'localTime');
  const local = new Date(now - now.getTimezoneOffset() * 60000).toISOString().slice(0, 19);
  const zone = /(Z|[+-]\d\d:\d\d)$/.exec(old)?.[0] || '';
  await rec.text('PUT', '/ISAPI/System/time', xml.replace(/<localTime>[^<]*/, `<localTime>${local}${zone}`)
    .replace(/<timeMode>[^<]*/, '<timeMode>manual'));
}

export const restart = rec => rec.text('PUT', '/ISAPI/System/reboot');
