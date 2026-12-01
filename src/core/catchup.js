// 时移/回看（catchup）地址生成
// 参考 Kodi PVR IPTV Simple / Tivimate 的 catchup-source 规范
// 支持类型：default / append / shift / archive / timeshift / flussonic(hls|dash|ts) / fs / vod / xc(xtream)
import { proxied } from './net.js';
import { fmtTime } from './util.js';

const HOUR_MS = 3600 * 1000;

// 两位补零
function pad(n, len = 2) {
  return String(n).padStart(len, '0');
}

// 模板里的日期分量按电视本地时区渲染：国内 IPTV 的 playseek 等参数认本地时间
function dateParts(sec) {
  const d = new Date(sec * 1000);
  return {
    Y: d.getFullYear(),
    m: pad(d.getMonth() + 1),
    d: pad(d.getDate()),
    H: pad(d.getHours()),
    M: pad(d.getMinutes()),
    S: pad(d.getSeconds())
  };
}

// 按格式（如 YmdHMS）把某个 epoch 秒渲染成日期串，使用本地时区
function fmtByPattern(sec, pattern) {
  const map = dateParts(sec);
  return pattern.replace(/[YmdHMS]/g, (c) => String(map[c]));
}

// UTC ISO 形式：2026-01-02T03:04:05Z
function isoOf(sec) {
  return new Date(sec * 1000).toISOString().slice(0, 19) + 'Z';
}

// {duration:60} 里的除数：0 或非整数按 1 处理
function divider(arg) {
  const n = arg ? parseInt(arg, 10) : 1;
  return Number.isInteger(n) && n > 0 ? n : 1;
}

// {{shift:start:-5m}} / {{shift:end:+10m}}：整体平移时间轴（含 duration/offset），只认第一处
function applyShift(template, ctx) {
  const re = /\{\{\s*shift\s*:\s*(start|end)\s*:\s*([+-]?\d+(?:\.\d+)?)\s*([smhd]?)s?\s*\}\}/gi;
  const m = re.exec(template);
  // 无论是否命中，指令本身都不能留在 URL 里
  const cleaned = template.replace(/\{\{\s*shift[^}]*\}\}/gi, '');
  if (!m) return { template: cleaned, ctx };
  const unit = (m[3] || 's').toLowerCase();
  const scale = unit === 'm' ? 60 : unit === 'h' ? 3600 : unit === 'd' ? 86400 : 1;
  const delta = Math.round(parseFloat(m[2]) * scale);
  const out = { ...ctx };
  if (m[1].toLowerCase() === 'start') out.start += delta;
  else out.end += delta;
  out.duration = Math.max(0, out.end - out.start);
  out.offset = Math.max(0, out.now - out.start);
  return { template: cleaned, ctx: out };
}

// 替换模板中的占位符，兼容 {token} 与 ${token}
// 支持 {token:YmdHMS} 时间格式、{duration:N} / {offset:N} 除数、ISO 形式、{start-year} 等分量
export function replaceTokens(template, ctx) {
  return template.replace(
    /\$?\{([a-zA-Z_][\w-]*|[YmdHMS])(?::([^}]+))?\}/g,
    (full, key, arg) => {
      const k = key.toLowerCase();
      const timeOf = (sec) => (arg ? fmtByPattern(sec, arg) : String(sec));
      switch (k) {
        case 'utc':
        case 'start':
        case 'timestamp':
          return timeOf(ctx.start);
        case 'utcend':
        case 'end':
          return timeOf(ctx.end);
        case 'lutc':
        case 'now':
        case 'current_utc':
          return timeOf(ctx.now);
        case 'start_iso':
          return isoOf(ctx.start);
        case 'end_iso':
          return isoOf(ctx.end);
        case 'now_iso':
          return isoOf(ctx.now);
        case 'duration':
          return String(Math.floor(ctx.duration / divider(arg)));
        case 'durmin':
          return String(Math.floor(ctx.duration / 60));
        case 'offset':
          return String(Math.max(0, Math.floor(ctx.offset / divider(arg))));
        case 'catchup-id':
          return String(ctx.catchupId || '');
        case 'channel-id':
          return encodeURIComponent(ctx.channelId || '');
      }
      // 单字母日期分量（大小写敏感）：基于 start
      if (key.length === 1 && 'YmdHMS'.indexOf(key) >= 0) {
        return String(dateParts(ctx.start)[key]);
      }
      // start-year / end-min 这类分量
      const parts = /^(start|end)-(year|mon|day|hour|min|sec)$/i.exec(key);
      if (parts) {
        const sec = parts[1].toLowerCase() === 'end' ? ctx.end : ctx.start;
        const d = new Date(sec * 1000);
        const v = {
          year: d.getFullYear(),
          mon: pad(d.getMonth() + 1),
          day: pad(d.getDate()),
          hour: pad(d.getHours()),
          min: pad(d.getMinutes()),
          sec: pad(d.getSeconds())
        }[parts[2].toLowerCase()];
        return String(v);
      }
      return full;
    }
  ).replace(/\$\{[^}]*\}/g, '');
}

// 拼接 URL 参数（正确处理 ? 与 &）
function appendToUrl(url, query) {
  if (!query) return url;
  const q = query.replace(/^[?&]/, '');
  return url + (url.includes('?') ? '&' : '?') + q;
}

// Flussonic 的固定窗口归档地址：<name>-<from>-<duration>.<ext>，保留 query/fragment
function flussonicUrl(url, start, duration, kind) {
  let u;
  try {
    u = new URL(url);
  } catch (e) {
    return null;
  }
  const parts = u.pathname.split('/');
  const file = parts.pop() || '';
  const ext = (/\.([a-z0-9]+)$/i.exec(file) || [])[1]?.toLowerCase() || '';
  let next = '';
  if (kind === 'dash' || ext === 'mpd') next = `archive-${start}-${duration}.mpd`;
  else if (kind === 'ts' || ext === 'ts' || /mpegts/i.test(file)) next = `archive-${start}-${duration}.ts`;
  else if (ext === 'm3u8') next = `${file.replace(/\.m3u8$/i, '')}-${start}-${duration}.m3u8`;
  if (!next) return null;
  parts.push(next);
  u.pathname = parts.join('/');
  return u.href;
}

/**
 * 判断某节目是否落在时移窗口内（可回看）
 * @param {object} channel 含 catchup / catchupDays
 * @param {object} programme 含 start(ms)
 * @param {number} defaultDays 默认时移天数
 */
export function isCatchupAvailable(channel, programme, defaultDays = 7) {
  if (!channel || !channel.catchup) return false;
  if (channel.catchupEnable === '0') return false;
  if (!programme || isNaN(programme.start)) return false;
  const now = Date.now();
  if (programme.start >= now) return false; // 未来节目不可回看
  // vod 型只认 XMLTV 里带 catchup-id 的节目；没有 id 又没模板时播不出来
  if (String(channel.catchup).toLowerCase() === 'vod' && !channel.catchupSource && !programme.catchupId) {
    return false;
  }
  const days = channel.catchupDays > 0 ? channel.catchupDays : defaultDays;
  const windowStart = now - days * 24 * 3600 * 1000;
  return programme.start >= windowStart;
}

/**
 * 没有 EPG 时的回看入口：把可回看窗口按整点切成时段。
 * 只在频道支持时移时返回；只列已经结束的整点时段（当前小时及以后不算回看），
 * 且夹在时移窗口内——窗口起点落在整点之间时，首段从窗口起点算起。
 * dateOffset 与菜单日期栏一致（0=今天，-1=昨天…）。
 * @returns {Array<{start:number, stop:number, title:string, synthetic:true}>}
 */
export function hourSlots(channel, dateOffset = 0, now = Date.now()) {
  if (!channel || !channel.catchup || channel.catchupEnable === '0') return [];
  const days = channel.catchupDays > 0 ? channel.catchupDays : 7;
  const windowStart = now - days * 24 * HOUR_MS;
  const day = new Date(now);
  day.setHours(0, 0, 0, 0);
  const dayStart = day.getTime() + dateOffset * 24 * HOUR_MS;
  const out = [];
  for (let h = 0; h < 24; h++) {
    const start = dayStart + h * HOUR_MS;
    const stop = start + HOUR_MS;
    if (stop > now) break; // 未结束的时段不能回看
    if (stop <= windowStart) continue; // 整段都在时移窗口之外
    const from = Math.max(start, windowStart);
    out.push({
      start: from,
      stop,
      title: fmtTime(from) + ' - ' + fmtTime(stop),
      synthetic: true
    });
  }
  return out;
}

/**
 * 生成回看地址
 * @param {object} channel { url, catchup, catchupSource, catchupCorrection, catchupEnable, tvgId }
 * @param {object} programme { start(ms), stop(ms), catchupId? }
 * @returns {string|null}
 */
export function buildCatchupUrl(channel, programme) {
  if (!channel || !programme || !channel.url) return null;
  if (channel.catchupEnable === '0') return null;
  // tvg-shift 平移视图会把 _epg 指回原始节目：网关按它自己的时间轴认 utc 参数，
  // 这里必须用源时间，不能用界面显示用的平移时间。
  const raw = programme._epg || programme;
  // catchup-correction：源声明的整体时间修正（小时，可带小数，如 -2.5）
  const corrSec = Math.round((parseFloat(channel.catchupCorrection) || 0) * 3600);
  const startSec = Math.floor(raw.start / 1000) + corrSec;
  const rawStop = isNaN(raw.stop) ? raw.start + 3600000 : raw.stop;
  const endSec = Math.floor(rawStop / 1000) + corrSec;
  const nowSec = Math.floor(Date.now() / 1000);
  let ctx = {
    start: startSec,
    end: endSec,
    now: nowSec,
    duration: Math.max(0, endSec - startSec),
    offset: Math.max(0, nowSec - startSec),
    catchupId: raw.catchupId || channel.tvgId || '',
    channelId: channel.tvgId || channel.name || ''
  };

  const type = (channel.catchup || 'default').toLowerCase();
  const source = channel.catchupSource || '';
  const hasVar = /\$?\{[^}]+\}/.test(source);
  const shifted = applyShift(source, ctx);
  ctx = shifted.ctx;
  const tpl = shifted.template;

  // URL 里用了 {catchup-id} 但节目没有 id：拼出来也是坏地址，直接判不可回看
  if (/\$?\{\s*catchup-id\s*\}/i.test(tpl) && !ctx.catchupId) return null;

  // 1) 有 catchup-source：先按旧语义处理，保持存量源兼容
  if (source) {
    // append 型：模板是要追加到直播 URL 后的参数串（安全处理 ? 与 &）
    if (type === 'append') {
      return appendToUrl(channel.url, replaceTokens(tpl, ctx));
    }
    // vod 型：模板生成地址；没模板时把节目的 catchup-id 当完整地址
    if (type === 'vod') {
      if (!hasVar && !source.includes('/')) {
        return /^https?:\/\//i.test(ctx.catchupId) ? ctx.catchupId : null;
      }
      const r = replaceTokens(tpl, ctx);
      if (/^https?:\/\//i.test(r)) return r;
      return channel.url + r;
    }
    // 带变量的模板：本身是完整 URL，或相对串拼回直播地址
    if (hasVar) {
      const resolved = replaceTokens(tpl, ctx);
      if (/^https?:\/\//i.test(resolved)) return resolved;
      return channel.url + resolved;
    }
    // 无变量的 source：完整 URL 直接使用，相对串拼在直播地址后（旧行为）
    if (/^https?:\/\//i.test(source)) return source;
    return channel.url + source;
  }

  // 2) 无模板，按类型走默认规则
  switch (type) {
    case 'archive':
      return appendToUrl(channel.url, `archive=${ctx.start}&archive_end=${ctx.end}`);

    case 'timeshift':
      return appendToUrl(channel.url, `timeshift=${ctx.start}&timenow=${ctx.now}`);

    case 'append':
    case 'default':
    case 'shift':
      return appendToUrl(channel.url, `utc=${ctx.start}&lutc=${ctx.now}`);

    case 'flussonic':
    case 'flussonic-hls':
      return flussonicUrl(channel.url, ctx.start, ctx.duration, 'hls');

    case 'flussonic-dash':
      return flussonicUrl(channel.url, ctx.start, ctx.duration, 'dash');

    case 'flussonic-ts':
    case 'fs':
      return flussonicUrl(channel.url, ctx.start, ctx.duration, 'ts');

    case 'vod':
      // 无模板的 vod 只认节目自带的 catchup-id（必须是完整地址）
      return /^https?:\/\//i.test(ctx.catchupId) ? ctx.catchupId : null;

    case 'xc':
    case 'xtream': {
      // 没有 Xtream 账号目录时无法拼 timeshift.php，退化为参数追加
      return appendToUrl(channel.url, `utc=${ctx.start}&lutc=${ctx.now}`);
    }

    default:
      return appendToUrl(channel.url, `utc=${ctx.start}&lutc=${ctx.now}`);
  }
}

// ---- 回看能力自动探测 ----
// 在线源（用户手填的 m3u）基本都不写 catchup 属性，源管理里也没这个字段，
// 于是 isCatchupAvailable() 第一道 `!channel.catchup` 就把回看按钮全挡掉了。
// 这里做的事：拿一段「肯定已经过去」的时间去试各种运营商时移写法，真能取到
// 历史分片才认，认下来的模板反向补进频道对象，回看按钮随之出现。

// 候选模板，按国内 IPTV 的常见程度排序，命中即止
export const CATCHUP_PRESETS = [
  // 电信/联通 IPTV 最常见（内置「广东联通」源用的就是这个）
  { catchup: 'append', catchupSource: '?playseek={utc:YmdHMS}-{utcend:YmdHMS}' },
  // 同上但用秒级 epoch
  { catchup: 'append', catchupSource: '?playseek={utc}-{utcend}' },
  // Kodi PVR IPTV Simple / Tivimate 默认
  { catchup: 'append', catchupSource: '?utc={utc}&lutc={lutc}' },
  { catchup: 'append', catchupSource: '?starttime={utc:YmdHMS}&endtime={utcend:YmdHMS}' },
  { catchup: 'append', catchupSource: '?begin={utc}&end={utcend}' },
  // Flussonic：.../index.m3u8 -> .../index-{start}-{duration}.m3u8
  { catchup: 'flussonic', catchupSource: '' }
];

// info.err 记下失败原因：timeout / net / http NNN / m3u / empty
function fetchText(url, timeout, info) {
  const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    if (ctrl) ctrl.abort();
  }, timeout);
  // 只在发请求时套代理（开发预览用），url 本身保持原样，好让下钻时相对地址能正确解析
  return fetch(proxied(url), { signal: ctrl ? ctrl.signal : undefined, cache: 'no-store' })
    .then((r) => {
      // 直接回视频流的（.ts/.flv 直链）不是播放列表，别把流读上几秒
      const type = (r.headers && r.headers.get && r.headers.get('content-type')) || '';
      if (r.ok && /^video\//i.test(type) && !/mpegurl/i.test(type)) {
        info.err = 'm3u';
        if (ctrl) ctrl.abort();
        return null;
      }
      if (r.ok) return r.text();
      info.err = 'http ' + r.status;
      return null;
    })
    .catch(() => {
      info.err = timedOut ? 'timeout' : 'net';
      return null;
    })
    .finally(() => clearTimeout(timer));
}

// 开发预览的代理会把列表里的地址改写成 /__proxy__?u=原地址，不拆回来所有分片的
// pathname 都一样，回看列表永远「跟直播重叠」
function entryUrl(line, base) {
  const u = new URL(line, base);
  const orig = u.pathname === '/__proxy__' && u.searchParams.get('u');
  return orig ? new URL(orig) : u;
}

/**
 * 取播放列表里的分片标识（只要 pathname，甩掉 accountinfo 之类每次都在变的 query）。
 * master playlist 会下钻一层。取不到有效播放列表返回 null，原因写进 info.err。
 */
async function segKeys(url, timeout = 6000, info = {}, depth = 0) {
  const txt = await fetchText(url, timeout, info);
  if (txt == null) return null;
  if (!/#EXTM3U/i.test(txt)) {
    info.err = 'm3u';
    return null;
  }
  const lines = txt.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  const media = lines.filter((l) => !l.startsWith('#'));
  if (!media.length) {
    info.err = 'empty';
    return null;
  }
  // master playlist：下钻到真正的媒体播放列表
  if (/#EXT-X-STREAM-INF/i.test(txt) && depth < 1) {
    let sub;
    try {
      sub = entryUrl(media[0], url).href;
    } catch (e) {
      info.err = 'm3u';
      return null;
    }
    return segKeys(sub, timeout, info, depth + 1);
  }
  return media.map((l) => {
    try {
      return entryUrl(l, url).pathname;
    } catch (e) {
      return l.split('?')[0];
    }
  });
}

// 探时移窗口用的候选天数，从大往小试、命中即止
const WINDOW_DAYS = [7, 3, 1, 6 / 24, 2 / 24, 1 / 24];
// 探测统一请求 10 分钟时长的内容。超出档案范围时，网关常常不报错，而是回一个
// 只含一两个分片、指向「最早可用时刻」的列表；拿分片数太少当作超窗信号。
const PROBE_MINUTES = 10;
const MIN_SEGS = 3;

function windowOf(liveUrl, preset, days) {
  const startMs = Date.now() - days * 24 * 3600 * 1000;
  return buildCatchupUrl(
    { url: liveUrl, ...preset },
    { start: startMs, stop: startMs + PROBE_MINUTES * 60 * 1000 }
  );
}

// 超时 / 请求失败 / 5xx 只说明这次没探成（网络忙、连接被占满、网关抽风），不代表网关不支持
export function isTransientProbeErr(r) {
  return r === 'timeout' || r === 'net' || /^http 5/.test(r);
}

// 一次尝试的结论：ok / live（还是直播分片）/ nK（分片太少）/ 取列表失败的原因
async function attempt(url, timeout, baseSet) {
  const info = {};
  const keys = await segKeys(url, timeout, info);
  if (!keys) return info.err || 'net';
  if (keys.some((k) => baseSet.has(k))) return 'live';
  if (keys.length < MIN_SEGS) return 'n' + keys.length;
  return 'ok';
}

function daysTag(d) {
  return d >= 1 ? d + 'd' : Math.round(d * 24) + 'h';
}

/**
 * 探测某条直播地址支持哪种回看写法、以及能往前回看多久。
 * @param {string} liveUrl 直播地址
 * @param {object} opts { timeout, trace }。trace 是个空对象时会被填上探测过程：
 *   reason（live / nomatch）、live（直播列表失败原因）、steps、transient、tz、ms
 * @returns {Promise<object|null>} { catchup, catchupSource, catchupDays }，不支持返回 null
 */
export async function probeCatchup(liveUrl, opts = {}) {
  const trace = opts.trace || {};
  trace.steps = [];
  trace.tz = -new Date().getTimezoneOffset() / 60;
  const t0 = Date.now();
  const done = (v) => {
    trace.ms = Date.now() - t0;
    return v;
  };
  if (!liveUrl || !/^https?:\/\//i.test(liveUrl)) {
    trace.reason = 'live';
    trace.live = 'url';
    return done(null);
  }
  // udpxy 组播转发（/rtp/、/udp/）是一条不停的 TS 流，没有时移，也不该去拉它
  if (/\/(rtp|udp)\//i.test(liveUrl)) {
    trace.reason = 'mcast';
    return done(null);
  }
  const timeout = opts.timeout || 6000;

  // 先摸清直播窗口里都有哪些分片，作为「这是直播、不是回看」的判据。
  // 这一步是整个探测的关键：实测有些网关对 ?starttime=&endtime= 这类不认识的
  // 参数照样回 HTTP 200，但吐的还是直播分片。只看状态码会把它当成支持回看，
  // 结果就是一个点进去在放直播的假入口。
  // 注意不能拿「分片列表是否完全相同」来判断——直播是滑动窗口，隔几秒列表就变了，
  // 那样会把被忽略的参数误判成回看。改看有没有重叠：参数被忽略必然还落在直播
  // 窗口里（跟基线有交集），真回看取到的历史分片则跟直播窗口完全不沾边。
  const liveInfo = {};
  const base = await segKeys(liveUrl, timeout, liveInfo);
  // 直播本身都取不到（要特殊 header / 被拦），没有基线就无法可靠判断。
  // 这时宁可不探，也不能猜——猜错就是个点进去黑屏的假回看入口。
  if (!base || !base.length) {
    trace.reason = 'live';
    trace.live = liveInfo.err || 'empty';
    trace.transient = isTransientProbeErr(trace.live);
    return done(null);
  }
  const baseSet = new Set(base);

  // 第一步：拿 1 小时前（肯定已过去、又离现在足够近）试出哪种写法有效
  let hit = null;
  for (let i = 0; i < CATCHUP_PRESETS.length; i++) {
    const preset = CATCHUP_PRESETS[i];
    const url = windowOf(liveUrl, preset, 1 / 24);
    if (!url || url === liveUrl) continue;
    const r = await attempt(url, timeout, baseSet);
    trace.steps.push(i + ':' + r);
    if (isTransientProbeErr(r)) trace.transient = true;
    if (r === 'ok') {
      hit = preset;
      break;
    }
  }
  if (!hit) {
    trace.reason = 'nomatch';
    return done(null);
  }

  // 第二步：试出能往前回看多久。默认 7 天在很多网关上是过头的——实测某广东联通
  // 网关只存约 2 小时，再往前请求会回一个单分片列表，播两秒就没了。按真实窗口
  // 标记，用户才不会点到播不出来的节目。
  let days = 1 / 24; // 上一步已经证明至少 1 小时可回看
  for (const d of WINDOW_DAYS) {
    if (d <= days) break;
    const r = await attempt(windowOf(liveUrl, hit, d), timeout, baseSet);
    trace.steps.push(daysTag(d) + ':' + r);
    if (isTransientProbeErr(r)) trace.transient = true;
    if (r === 'ok') {
      days = d;
      break;
    }
  }

  return done({ ...hit, catchupDays: days });
}
