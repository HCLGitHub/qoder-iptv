// 原生起播前的源结构预检。
// 4K/HEVC 直连 TS（udpxy 组播转单播）把坏数据交给电视解码器后，只能等 media error
// 收场；而每起一次硬件解码就多一次把 VMCU 打成 panic 的机会（见 Player._nativeMarkBad）。
// 这里在解码器启动前抓首段验包结构：不是 TS 的响应（错误页、空体、转单播失败）直接拦下。
// 只验包级结构，不解 PES：PES 层的脏包仍由解码错误路径兜底。

const TS_PACKET = 188;
const M2TS_PACKET = 192; // 包前多 4 字节时间戳的封装（192 - 188）
const SYNC = 0x47;

// 按固定步长扫一遍，统计同步字节命中数与置了 TEI（传输错误指示）的包数
function scan(data, base, step) {
  let packets = 0;
  let sync = 0;
  let tei = 0;
  for (let i = base; i + step <= data.length; i += step) {
    packets++;
    if (data[i] !== SYNC) continue;
    sync++;
    if (data[i + 1] & 0x80) tei++;
  }
  return { packets, sync, tei };
}

// 坏流的第一包未必从 0 字节开始（有的网关会带上少量头），
// 所以在步长内枚举起点，取同步命中最多的一组。
function bestAlignment(data, step) {
  let best = scan(data, 0, step);
  best.base = 0;
  for (let base = 1; base < step; base++) {
    const r = scan(data, base, step);
    if (r.sync > best.sync) {
      r.base = base;
      best = r;
    }
  }
  return best;
}

/**
 * 判断首段字节是否像一路可用的 MPEG-TS。
 * @param {Uint8Array} data
 * @param {{ minPackets?: number, syncRatio?: number, teiRatio?: number }} [opt]
 * @returns {{ ok: boolean, reason: string, mode?: string, ratio?: number, tei?: number }}
 */
export function checkTsChunk(data, opt = {}) {
  const minPackets = opt.minPackets || 16;
  const syncRatio = opt.syncRatio || 0.98;
  const teiRatio = opt.teiRatio || 0.1;
  const len = data ? data.length : 0;
  if (len < TS_PACKET * minPackets) return { ok: false, reason: 'short(' + len + 'B)' };
  const a188 = bestAlignment(data, TS_PACKET);
  const a192 = bestAlignment(data, M2TS_PACKET);
  const best = a192.sync > a188.sync
    ? { packets: a192.packets, sync: a192.sync, tei: a192.tei, mode: 'm2ts' }
    : { packets: a188.packets, sync: a188.sync, tei: a188.tei, mode: 'ts' };
  const ratio = best.packets ? best.sync / best.packets : 0;
  if (best.sync < minPackets || ratio < syncRatio) {
    return { ok: false, reason: 'no-sync', mode: best.mode, ratio };
  }
  const tei = best.sync ? best.tei / best.sync : 1;
  if (tei > teiRatio) return { ok: false, reason: 'tei', mode: best.mode, ratio, tei };
  return { ok: true, reason: 'ok', mode: best.mode, ratio, tei };
}

// 读首段就停，不把直播流一直读下去
async function readHead(res, max) {
  if (res.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader();
    const chunks = [];
    let n = 0;
    try {
      while (n < max) {
        const r = await reader.read();
        if (r.done) break;
        chunks.push(r.value);
        n += r.value.length;
      }
    } finally {
      try { reader.cancel(); } catch (e) {}
    }
    const out = new Uint8Array(Math.min(n, max));
    let off = 0;
    for (const c of chunks) {
      const take = Math.min(c.length, out.length - off);
      out.set(c.subarray(0, take), off);
      off += take;
      if (off >= out.length) break;
    }
    return out;
  }
  const all = new Uint8Array(await res.arrayBuffer());
  return all.slice(0, max);
}

/**
 * 抓取地址首段并预检。
 * ok 三态：true 可用；false 确认不是可用 TS（可判定为坏源）；
 * null 探测本身失败（超时/网络/被换台中断），不判死，交原生按原逻辑处理。
 * @param {string} url
 * @param {{ bytes?: number, timeoutMs?: number, signal?: AbortSignal }} [opt]
 * @returns {Promise<{ ok: boolean|null, reason: string, mode?: string }>}
 */
export async function probeTsStream(url, opt = {}) {
  const bytes = opt.bytes || 32768;
  const timeoutMs = opt.timeoutMs || 3000;
  const ctrl = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    ctrl.abort();
  }, timeoutMs);
  const onAbort = () => ctrl.abort();
  if (opt.signal) {
    if (opt.signal.aborted) ctrl.abort();
    else opt.signal.addEventListener('abort', onAbort);
  }
  try {
    const res = await fetch(url, { signal: ctrl.signal, cache: 'no-store' });
    if (!res.ok) return { ok: false, reason: 'http ' + res.status };
    return checkTsChunk(await readHead(res, bytes), opt);
  } catch (e) {
    if (timedOut) return { ok: null, reason: 'timeout' };
    if (e && e.name === 'AbortError') return { ok: null, reason: 'aborted' };
    return { ok: null, reason: 'fetch' };
  } finally {
    clearTimeout(timer);
    if (opt.signal) opt.signal.removeEventListener('abort', onAbort);
  }
}
