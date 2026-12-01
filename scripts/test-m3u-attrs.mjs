// Run: node --test scripts/test-m3u-attrs.mjs
// M3U 属性扩展（catchup-type / tvg-rec / 头部级 catchup 默认 / tvg-shift / tvg-chno）、
// EPG 时移平移视图、回看地址沿用源时间轴的单元测试。无网络、无 DOM 依赖。
import test from 'node:test';
import assert from 'node:assert/strict';
import { parseM3U, renumberChannels } from '../src/core/m3uParser.js';
import { buildCatchupUrl, hourSlots, isCatchupAvailable } from '../src/core/catchup.js';
import { parseXMLTV } from '../src/core/xmltvParser.js';
import { epgStore as store } from '../src/core/epgStore.js';

test('header-level catchup defaults apply to channels without their own attributes', () => {
  const { channels } = parseM3U([
    '#EXTM3U catchup="default" catchup-source="http://gw/{utc}-{utcend}" catchup-days="3"',
    '#EXTINF:-1 tvg-id="a" group-title="G",A',
    'http://a.m3u8',
    '#EXTINF:-1 tvg-id="b" group-title="G" catchup="append" catchup-days="14",B',
    'http://b.m3u8'
  ].join('\n'));
  assert.equal(channels[0].catchup, 'default');
  assert.equal(channels[0].catchupSource, 'http://gw/{utc}-{utcend}');
  assert.equal(channels[0].catchupDays, 3);
  assert.equal(channels[1].catchup, 'append'); // 频道级类型覆盖头部
  assert.equal(channels[1].catchupDays, 14); // 频道级天数覆盖头部
});

test('catchup-type and tvg-rec aliases resolve like tivimate-style sources', () => {
  const { channels } = parseM3U([
    '#EXTM3U',
    '#EXTINF:-1 tvg-id="a" group-title="G" catchup-type="flussonic",A',
    'http://a.m3u8',
    '#EXTINF:-1 tvg-id="b" group-title="G" tvg-rec="14",B',
    'http://b.m3u8'
  ].join('\n'));
  assert.equal(channels[0].catchup, 'flussonic');
  assert.equal(channels[1].catchup, 'default'); // 只写天数没写类型 → default
  assert.equal(channels[1].catchupDays, 14);
});

test('legacy timeshift alias keeps day semantics and is not overridden by header days', () => {
  const { channels } = parseM3U([
    '#EXTM3U catchup-days="2"',
    '#EXTINF:-1 group-title="G",A',
    'http://a.m3u8',
    '#EXTINF:-1 group-title="G" timeshift="5",B',
    'http://b.m3u8'
  ].join('\n'));
  assert.equal(channels[0].catchupDays, 2);
  assert.equal(channels[0].catchup, 'default');
  assert.equal(channels[1].catchupDays, 5); // 频道级 timeshift 仍优先于头部天数
});

test('header catchup-source backfills while channel catchup-days wins', () => {
  const { channels } = parseM3U([
    '#EXTM3U catchup-source="?utc={utc}&lutc={lutc}" catchup-days="7"',
    '#EXTINF:-1 group-title="G" catchup-days="1",A',
    'http://a.m3u8'
  ].join('\n'));
  assert.equal(channels[0].catchupSource, '?utc={utc}&lutc={lutc}');
  assert.equal(channels[0].catchupDays, 1);
});

test('tvg-shift resolves per channel with header fallback and defaults to 0', () => {
  const { channels } = parseM3U([
    '#EXTM3U tvg-shift="2"',
    '#EXTINF:-1 group-title="G",A',
    'http://a.m3u8',
    '#EXTINF:-1 group-title="G" tvg-shift="-5",B',
    'http://b.m3u8',
    '#EXTINF:-1 group-title="G" tvg-shift="junk",C',
    'http://c.m3u8'
  ].join('\n'), 'http://x/list.m3u');
  assert.equal(channels[0].tvgShift, 2); // 头部默认兜底
  assert.equal(channels[1].tvgShift, -5); // 频道级覆盖，支持负数
  assert.equal(channels[2].tvgShift, 2); // 非法值回落到头部默认
  const bare = parseM3U('#EXTINF:-1 group-title="G",D\nhttp://d.m3u8').channels;
  assert.equal(bare[0].tvgShift, 0);
});

test('tvg-shift merges from the first source that declares it', () => {
  const { channels } = parseM3U([
    '#EXTM3U',
    '#EXTINF:-1 group-title="G",Same',
    'http://a.m3u8',
    '#EXTINF:-1 group-title="G" tvg-shift="3",Same',
    'http://b.m3u8'
  ].join('\n'));
  assert.equal(channels.length, 1);
  assert.equal(channels[0].tvgShift, 3);
});

test('comma inside a quoted attribute does not truncate the channel title', () => {
  const { channels } = parseM3U([
    '#EXTM3U',
    '#EXTINF:-1 group-title="电影,频道" tvg-name="星光,影视",星光影视',
    'http://a.m3u8'
  ].join('\n'));
  assert.equal(channels[0].name, '星光影视');
  assert.equal(channels[0].group, '电影,频道');
  assert.equal(channels[0].epgName, '星光,影视');
});

function chan(chnoRaw) {
  return { chnoRaw, group: 'G' };
}

test('renumber without any tvg-chno keeps sequential per-group numbering', () => {
  const list = [chan(0), chan(0), chan(0)];
  renumberChannels(list);
  assert.deepEqual(list.map((c) => c.chno), ['1', '2', '3']);
  assert.deepEqual(list.map((c) => c.index), [1, 2, 3]);
});

test('declared tvg-chno is preserved; duplicates and gaps are auto-filled', () => {
  const list = [chan(0), chan(5), chan(5), chan(0), chan(12)];
  renumberChannels(list);
  // 5 保留一次；重复者与未声明者按出现顺序补未占用号
  assert.deepEqual(list.map((c) => c.chno), ['1', '5', '2', '3', '12']);
  // index 仍按分组顺序连编，作内部序号
  assert.deepEqual(list.map((c) => c.index), [1, 2, 3, 4, 5]);
});

test('non-numeric tvg-chno is ignored and its channel gets a free number', () => {
  const list = [chan(9), chan(-3), chan(0)];
  renumberChannels(list);
  assert.deepEqual(list.map((c) => c.chno), ['9', '1', '2']);
});

test('tvg-chno stays stable when main.js renumbers a filtered subset', () => {
  const list = [chan(0), chan(101), chan(0), chan(103)];
  renumberChannels(list.filter((c) => c.chnoRaw !== 103)); // 模拟隐藏分组后的可见子集
  assert.deepEqual(list.filter((c) => c.chno).map((c) => c.chno), ['1', '101', '2']);
});

test('shifted EPG view offsets times, exposes originals via _epg and caches by identity', () => {
  const base = new Date(2026, 8, 10, 8).getTime();
  const raw = [
    { start: base, stop: base + 3600000, title: 'A', desc: '' },
    { start: base + 3600000, stop: NaN, title: 'B', desc: '' }
  ];
  store.clear();
  store.mode = 'xmltv';
  store.loaded = true;
  store.programmes.set('tv', raw);
  const channel = { key: 'tv', name: 'TV', epgName: 'TV', tvgId: 'tv', tvgShift: 2 };
  const two = store.getList(channel);
  assert.equal(two[0].start, base + 2 * 3600000);
  assert.equal(two[0].stop, base + 3 * 3600000);
  assert.equal(two[1].stop + 2 * 3600000, NaN); // NaN stop 平移后仍为 NaN
  assert.equal(two[0]._epg, raw[0]); // 原始节目对象挂回 _epg 供回看使用
  assert.equal(store.getList(channel), two); // 同一底层数组 → 命中平移缓存
  assert.equal(store.getList({ ...channel, tvgShift: 0 })[0], raw[0]); // 无时移原样返回
  assert.equal(raw[0].start, base); // 原始数据不被写入
  const one = store.getList({ ...channel, tvgShift: 1 });
  assert.equal(one[0].start, base + 3600000);
  assert.equal(store.getList({ ...channel, tvgShift: 2 }), two); // 换查别的频道后再回来仍命中
  store.clear();
  store.mode = 'xmltv';
  store.loaded = true;
  assert.deepEqual(store.getList(channel), []); // clear 后缓存与数据一并失效
});

test('catchup URLs use the source timeline (_epg), not the shifted display time', () => {
  const base = new Date(Date.UTC(2026, 8, 10, 0)).getTime();
  const shifted = {
    start: base + 5 * 3600000,
    stop: base + 6 * 3600000,
    title: 'A',
    _epg: { start: base, stop: base + 3600000 }
  };
  const url = buildCatchupUrl(
    { url: 'http://gw/live.m3u8', catchup: 'append' },
    shifted
  );
  assert.equal(url, 'http://gw/live.m3u8?utc=' + base / 1000 + '&lutc=' + Math.floor(Date.now() / 1000));
  // 无 _epg 的普通节目（探测路径）行为不变
  const plain = buildCatchupUrl(
    { url: 'http://gw/live.m3u8', catchup: 'append' },
    { start: base, stop: base + 3600000 }
  );
  assert.equal(plain, 'http://gw/live.m3u8?utc=' + base / 1000 + '&lutc=' + Math.floor(Date.now() / 1000));
});

test('hourly catch-up slots split a day without EPG into finished hours only', () => {
  const now = new Date(2026, 8, 10, 14, 35, 0).getTime();
  const ch = { catchup: 'append', catchupDays: 7 };
  const today = hourSlots(ch, 0, now);
  assert.equal(today.length, 14); // 00:00~13:00；14:35 尚未结束当前小时
  assert.equal(today[0].title, '00:00 - 01:00');
  assert.equal(today[today.length - 1].title, '13:00 - 14:00');
  assert.ok(today.every((p) => p.synthetic));
  assert.deepEqual(hourSlots({ name: 'no-catchup' }, 0, now), []); // 不支持时移就没有兜底
  assert.deepEqual(hourSlots(ch, 1, now), []); // 未来日期没有可回看时段
});

test('archive and timeshift catch-up types append their documented query', () => {
  const start = Date.UTC(2026, 8, 10, 0);
  const prog = { start, stop: start + 3600000 };
  assert.equal(
    buildCatchupUrl({ url: 'http://gw/ch1/index.m3u8?token=t1', catchup: 'archive' }, prog),
    'http://gw/ch1/index.m3u8?token=t1&archive=' + start / 1000 + '&archive_end=' + (start / 1000 + 3600)
  );
  assert.equal(
    buildCatchupUrl({ url: 'http://gw/ch1/index.m3u8', catchup: 'timeshift' }, prog),
    'http://gw/ch1/index.m3u8?timeshift=' + start / 1000 + '&timenow=' + Math.floor(Date.now() / 1000)
  );
});

test('flussonic variants derive the fixed-window archive URL and keep the query', () => {
  const start = Date.UTC(2026, 8, 10, 0);
  const prog = { start, stop: start + 3600000 };
  const s = start / 1000;
  const d = 3600;
  assert.equal(
    buildCatchupUrl({ url: 'http://gw/ch4/index.m3u8?token=t1', catchup: 'flussonic' }, prog),
    `http://gw/ch4/index-${s}-${d}.m3u8?token=t1`
  );
  assert.equal(
    buildCatchupUrl({ url: 'http://gw/ch4/mono.m3u8', catchup: 'flussonic-hls' }, prog),
    `http://gw/ch4/mono-${s}-${d}.m3u8`
  );
  assert.equal(
    buildCatchupUrl({ url: 'http://gw/ch4/stream.mpd', catchup: 'flussonic-dash' }, prog),
    `http://gw/ch4/archive-${s}-${d}.mpd`
  );
  assert.equal(
    buildCatchupUrl({ url: 'http://gw/ch4/ch.ts', catchup: 'fs' }, prog),
    `http://gw/ch4/archive-${s}-${d}.ts`
  );
  // 推导不出归档地址（裸流地址）时不生成坏链接
  assert.equal(buildCatchupUrl({ url: 'http://gw/ch4/live', catchup: 'flussonic' }, prog), null);
});

test('catchup-correction shifts both ends and catchup-enable=0 disables the channel', () => {
  const start = Date.UTC(2026, 8, 10, 0);
  const prog = { start, stop: start + 3600000 };
  const url = buildCatchupUrl(
    { url: 'http://gw/live.m3u8', catchup: 'append', catchupCorrection: -2.5 },
    prog
  );
  const shiftedStart = start / 1000 - 2.5 * 3600;
  assert.equal(url, 'http://gw/live.m3u8?utc=' + shiftedStart + '&lutc=' + Math.floor(Date.now() / 1000));
  assert.equal(
    buildCatchupUrl({ url: 'http://gw/live.m3u8', catchup: 'append', catchupEnable: '0' }, prog),
    null
  );
});

test('catchup-time converts to days and merges with catchup-days by the larger value', () => {
  const { channels } = parseM3U([
    '#EXTM3U catchup="default"',
    '#EXTINF:-1 group-title="G" catchup-time="7200",A',
    'http://a.m3u8',
    '#EXTINF:-1 group-title="G" catchup-days="1" catchup-time="43200",B',
    'http://b.m3u8',
    '#EXTINF:-1 group-title="G" catchup-enable="0",C',
    'http://c.m3u8',
    '#EXTINF:-1 group-title="G" catchup-enable="1",D',
    'http://d.m3u8',
    '#EXTINF:-1 group-title="G" catchup-correction="-2.5",E',
    'http://e.m3u8'
  ].join('\n'));
  assert.equal(channels[0].catchupDays, 2 / 24);
  assert.equal(channels[1].catchupDays, 1); // 两者取大：1 天 > 12 小时
  assert.equal(channels[2].catchup, ''); // catchup-enable=0 关掉头部默认
  assert.equal(channels[3].catchup, 'shift'); // 只开 enable 没类型 → shift
  assert.equal(channels[4].catchupCorrection, -2.5);
});

test('catchup templates support ISO, duration dividers, date parts and the shift directive', () => {
  const start = Date.UTC(2026, 8, 10, 0);
  const prog = { start, stop: start + 3600000 };
  const built = (source) => buildCatchupUrl(
    { url: 'http://gw/live.m3u8', catchup: 'default', catchupSource: source },
    prog
  );
  assert.equal(
    built('http://gw/{start_iso}/{end_iso}?d={duration:60}&m=${durmin}'),
    'http://gw/2026-09-10T00:00:00Z/2026-09-10T01:00:00Z?d=60&m=60'
  );
  const d = new Date(start);
  const two = (n) => String(n).padStart(2, '0');
  assert.equal(
    built('http://gw/{Y}{m}{d}-{H}{M}'),
    'http://gw/' + d.getFullYear() + two(d.getMonth() + 1) + two(d.getDate())
      + '-' + two(d.getHours()) + two(d.getMinutes())
  );
  assert.equal(
    built('?date={start-year}-{start-mon}-{start-day}&s={{shift:start:-5m}}'),
    'http://gw/live.m3u8?date=2026-09-10&s='
  );
  // 平移应用在变量上：utc 变成 start-300
  assert.equal(
    buildCatchupUrl(
      { url: 'http://gw/live.m3u8', catchup: 'default', catchupSource: '?u={{shift:start:-5m}}{utc}' },
      prog
    ),
    'http://gw/live.m3u8?u=' + (start / 1000 - 300)
  );
});

test('vod catch-up plays the programme catchup-id, and hides programmes without one', () => {
  const start = Date.now() - 3600000;
  const withId = { start, stop: start + 3600000, catchupId: 'http://gw/archive/p1.m3u8' };
  assert.equal(buildCatchupUrl({ url: 'http://gw/live', catchup: 'vod' }, withId), withId.catchupId);
  assert.equal(buildCatchupUrl({ url: 'http://gw/live', catchup: 'vod' }, { start, stop: start + 1, catchupId: 'p1' }), null);
  assert.equal(buildCatchupUrl({ url: 'http://gw/live', catchup: 'vod' }, { start, stop: start + 1 }), null);
  assert.equal(isCatchupAvailable({ catchup: 'vod' }, { start, stop: start + 1 }), false);
  assert.equal(isCatchupAvailable({ catchup: 'vod' }, withId), true);
  // 模板里用到 {catchup-id} 但节目没 id：不生成坏地址
  assert.equal(
    buildCatchupUrl({ url: 'http://gw/live', catchup: 'default', catchupSource: 'http://gw/{catchup-id}.m3u8' }, { start, stop: start + 1 }),
    null
  );
});

test('XMLTV programmes keep their catchup-id attribute', () => {
  globalThis.DOMParser = class {
    parseFromString() {
      const node = (attrs) => ({
        getAttribute: (k) => attrs[k] || '',
        getElementsByTagName: () => []
      });
      return {
        getElementsByTagName: (tag) => tag === 'programme' ? [node({
          channel: 'c1', start: '20260910080000 +0000', stop: '20260910090000 +0000', 'catchup-id': 'p1'
        })] : []
      };
    }
  };
  try {
    const { programmes } = parseXMLTV('<tv/>');
    assert.equal(programmes.get('c1')[0].catchupId, 'p1');
  } finally {
    delete globalThis.DOMParser;
  }
});

test('hourly catch-up slots clamp to the shift window and keep hour boundaries', () => {
  const now = new Date(2026, 8, 10, 14, 35, 0).getTime();
  const oneHour = { catchup: 'append', catchupDays: 1 / 24 };
  const s = hourSlots(oneHour, 0, now);
  assert.equal(s.length, 1); // 只有 13:00~14:00 落在 1 小时窗口内
  assert.equal(s[0].start, now - 60 * 60 * 1000); // 窗口起点 13:35，首段从窗口起点算
  assert.equal(s[0].stop, new Date(2026, 8, 10, 14, 0, 0).getTime());
  assert.equal(s[0].title, '13:35 - 14:00');
  // 昨天：14:00 之前整段在窗口外，从 14:35 起按整点结束
  const y = hourSlots({ catchup: 'append', catchupDays: 1 }, -1, now);
  assert.equal(y.length, 10); // 14:35~24:00
  assert.equal(y[0].start, now - 24 * 3600 * 1000);
  assert.equal(y[y.length - 1].title, '23:00 - 00:00');
});
