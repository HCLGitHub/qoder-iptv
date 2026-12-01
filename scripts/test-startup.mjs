import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import Hls from 'hls.js';
import { Player } from '../src/player/Player.js';
import { NetSpeed } from '../src/ui/NetSpeed.js';
import { StatusBar } from '../src/ui/StatusBar.js';
import { setLang } from '../src/core/i18n.js';

const flush = () => new Promise((resolve) => setImmediate(resolve));
const ranges = (items) => ({ length: items.length, start: (i) => items[i][0], end: (i) => items[i][1] });

test('webOS graphics use a 4K canvas for native sharpness on UHD panels', async () => {
  const info = JSON.parse(await readFile(new URL('../appinfo.json', import.meta.url), 'utf8'));
  assert.equal(info.resolution, '3840x2160');
});

function fixture(t) {
  t.mock.method(console, 'log', () => {});
  const listeners = new Map();
  const video = {
    currentTime: 10,
    buffered: ranges([[10, 16]]),
    readyState: 2,
    paused: false,
    ended: false,
    seeking: false,
    playbackRate: 1,
    videoWidth: 0,
    error: null,
    muted: false,
    addEventListener(event, fn) {
      if (!listeners.has(event)) listeners.set(event, []);
      listeners.get(event).push(fn);
    },
    emit(event) { for (const fn of listeners.get(event) || []) fn(); },
    play() { return Promise.resolve(); },
    pause() { this.paused = true; },
    removeAttribute() {},
    load() {},
    canPlayType() { return ''; }
  };
  const player = new Player(video);
  player.current = { channel: { name: 'Test' }, url: 'https://example.test/live.m3u8' };
  player._activePath = 'hls';
  player._phase = { t0: Date.now() };
  player.hls = { config: { maxBufferLength: 30 }, destroy() {} };
  t.after(() => player.stop());
  return { player, video };
}

test('play() AbortError 不静音、不重试', async (t) => {
  const { player, video } = fixture(t);
  let calls = 0;
  video.play = () => { calls++; return Promise.reject(new DOMException('interrupted', 'AbortError')); };
  player._tryPlay();
  await flush();
  assert.equal(calls, 1);
  assert.equal(video.muted, false);
});

test('仅当前载入的自动播放权限拒绝才静音重试', async (t) => {
  const { player, video } = fixture(t);
  let calls = 0;
  video.play = () => ++calls === 1
    ? Promise.reject(new DOMException('blocked', 'NotAllowedError'))
    : Promise.resolve();
  player._tryPlay();
  await flush();
  assert.equal(calls, 2);
  assert.equal(video.muted, true);
});

test('换台、原生回退或停止后，旧 play Promise 不得重试', async (t) => {  const { player, video } = fixture(t);
  for (const change of [
    () => { player._phase = { t0: Date.now() }; },
    () => { player._activePath = 'native'; },
    () => { player.stop(); }
  ]) {
    let reject;
    let calls = 0;
    player._activePath = 'hls';
    video.muted = false;
    video.play = () => { calls++; return new Promise((_, no) => { reject = no; }); };
    player._tryPlay();
    change();
    reject(new DOMException('late', 'NotAllowedError'));
    await flush();
    assert.equal(calls, 1);
    assert.equal(video.muted, false);
  }
});

test('原生播放途中解码出错先重载两次再报错', (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100000 });
  const { player, video } = fixture(t);
  player._activePath = 'native';
  player._proxiedUrl = player.current.url;
  player._playedOnce = true;
  let reloads = 0;
  let errors = 0;
  player._startNative = () => { reloads++; };
  player.onError = () => { errors++; };
  video.error = { code: 3 };
  video.emit('error');
  assert.equal(errors, 0, '第一次错误应静默重连');
  t.mock.timers.tick(1200);
  assert.equal(reloads, 1);
  video.emit('error');
  t.mock.timers.tick(2400);
  assert.equal(reloads, 2);
  video.emit('error');
  assert.equal(reloads, 2, '重载次数有上限');
  assert.equal(errors, 1, '重试用完才把错误交给上层');
  video.error = null;
});

test('原生起播即失败、回看出错都不走重载', (t) => {
  const { player, video } = fixture(t);
  player._activePath = 'native';
  player._proxiedUrl = player.current.url;
  let reloads = 0;
  let errors = 0;
  player._startNative = () => { reloads++; };
  player.onError = () => { errors++; };
  video.error = { code: 3 };
  video.emit('error');
  assert.equal(reloads, 0, '没出过画面：重载救不了格式问题');
  assert.equal(errors, 1);
  player.mode = 'catchup';
  player._playedOnce = true;
  video.emit('error');
  assert.equal(reloads, 0, '回看重载会丢进度');
  assert.equal(errors, 2);
  video.error = null;
});

test('4K/HEVC 原生解码出错不原地重载，并记住这条地址', (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100000 });
  const { player, video } = fixture(t);
  player._activePath = 'native';
  player._proxiedUrl = player.current.url;
  player._playedOnce = true;
  player.current.channel.name = 'CCTV-4K';
  let reloads = 0;
  let errors = 0;
  player._startNative = () => { reloads++; };
  player.onError = () => { errors++; };
  video.error = { code: 3 };
  video.emit('error');
  t.mock.timers.tick(5000);
  assert.equal(reloads, 0, '4K 坏流不再重起解码管线');
  assert.equal(errors, 1);
  assert.equal(player._nativeBad.has(player.current.url), true);
  assert.equal(player._nativeAllowed(player.current.url), false, '这条地址本场不再交原生');
  video.error = null;
});

test('原生解码连续两次彻底失败后本场熔断并只提示一次', (t) => {
  const { player, video } = fixture(t);
  player._activePath = 'native';
  player._proxiedUrl = player.current.url;
  player._playedOnce = true;
  player.current.channel.name = 'CCTV-4K';
  let notices = 0;
  player.onNotice = () => { notices++; };
  player.onError = () => {};
  video.error = { code: 3 };
  video.emit('error');
  assert.equal(player._nativeOff, false, '一次失败还不够熔断');
  assert.equal(notices, 0);
  video.emit('error');
  assert.equal(player._nativeOff, true);
  assert.equal(notices, 1);
  video.emit('error');
  assert.equal(notices, 1, '提示只发一次');
  player._decoder = 'native';
  player._triedNativeFallback = false;
  assert.equal(player._fallbackToNative('media'), false, '熔断后不再回退原生');
  assert.equal(player._willUseNative('https://example.test/other.m3u8'), false);
  assert.equal(player._looksHevc('https://example.test/other.m3u8'), false);
  // 4K/HEVC 台没有 hls.js 退路：熔断不封杀它们，否则这些台只剩报错；坏账地址依旧拒绝
  assert.equal(player._nativeAllowed('https://example.test/4k.m3u8'), true, '熔断不封杀 4K 地址');
  assert.equal(player._nativeAllowed(player.current.url, true), false, '坏账地址依旧拒绝');
  video.error = null;
});

function clock(t) {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: 100000 });
  return (ms) => t.mock.timers.tick(ms);
}

test('首帧停在连续缓冲首边界超过1秒，仅内移50ms一次', (t) => {
  const tick = clock(t);
  const { player, video } = fixture(t);
  player._watchStartup();
  tick(800);
  assert.equal(video.currentTime, 10);
  tick(200);
  assert.equal(video.currentTime, 10.05);
  assert.equal(player.startupStatus().nudged, true);
  assert.equal(player.startupStatus().motion, null);
  video.currentTime = 10;
  tick(2000);
  assert.equal(video.currentTime, 10, '不能反复seek');
});

test('正常起播时间推进立即结束观察，不延迟play也不校正', (t) => {
  const tick = clock(t);
  const { player, video } = fixture(t);
  let calls = 0;
  video.play = () => { calls++; return Promise.resolve(); };
  player._tryPlay();
  player._watchStartup();
  assert.equal(calls, 1);
  video.currentTime = 10.25;
  tick(200);
  assert.equal(player.startupStatus().reason, 'moving');
  assert.equal(player.startupStatus().nudged, false);
  assert.equal(player._startupTimer, null);
  tick(5000);
  assert.equal(video.currentTime, 10.25);
});

test('playing和首帧可用不冒充播放时间推进', (t) => {
  const tick = clock(t);
  const { player, video } = fixture(t);
  player._watchStartup();
  video.emit('loadeddata');
  video.emit('playing');
  tick(200);
  const status = player.startupStatus();
  assert.equal(status.data, 0);
  assert.equal(status.playing, 0);
  assert.equal(status.motion, null);
  assert.notEqual(status.reason, 'moving');
});

for (const [name, configure] of [
  ['缓冲不足', (p, v) => { v.buffered = ranges([[10, 10.4]]); }],
  ['音视频缓冲有空洞', (p, v) => { v.buffered = ranges([[9, 10.1], [10.3, 20]]); }],
  ['当前落在空洞内', (p, v) => { v.currentTime = 10.2; v.buffered = ranges([[9, 10.1], [10.3, 20]]); }],
  ['正在seeking', (p, v) => { v.seeking = true; }],
  ['尚无当前帧', (p, v) => { v.readyState = 1; }],
  ['已有后续帧交由HLS恢复', (p, v) => { v.readyState = 3; }],
  ['数据充足交由HLS恢复', (p, v) => { v.readyState = 4; }],
  ['暂停', (p, v) => { v.paused = true; }],
  ['片中间位置', (p, v) => { v.currentTime = 11; }],
  ['回看', (p) => { p.mode = 'catchup'; }],
  ['当前主片未完成', (p) => { p.hls.inFlightFragments = { main: { state: 'PARSING', frag: { start: 10 } } }; }],
  ['当前音轨未完成', (p) => { p.hls.inFlightFragments = { audio: { state: 'FRAG_LOADING', frag: { start: 9.8 } } }; }]
]) {
  test(name + '不能做首边界校正', (t) => {
    const tick = clock(t);
    const { player, video } = fixture(t);
    configure(player, video);
    const pos = video.currentTime;
    player._watchStartup();
    tick(1800);
    assert.equal(video.currentTime, pos);
    assert.equal(player.startupStatus().nudged, false);
  });
}

test('下一片的下载不阻止已有连续缓冲内的首边界校正', (t) => {
  const tick = clock(t);
  const { player, video } = fixture(t);
  player.hls.inFlightFragments = { main: { state: 'FRAG_LOADING', frag: { start: 16 } } };
  player._watchStartup();
  tick(1000);
  assert.equal(video.currentTime, 10.05);
});

test('seek跳时不当成播放，seek完成后重新计算停滞时间', (t) => {
  const tick = clock(t);
  const { player, video } = fixture(t);
  video.currentTime = 0;
  video.seeking = true;
  player._watchStartup();
  tick(2000);
  video.currentTime = 10;
  video.seeking = false;
  video.emit('seeked');
  assert.equal(player.startupStatus().motion, null);
  tick(800);
  assert.equal(video.currentTime, 10);
  tick(200);
  assert.equal(video.currentTime, 10.05);
});

test('超时观察不残留定时器，不绕过原有失败看门狗', (t) => {
  const tick = clock(t);
  const { player, video } = fixture(t);
  video.seeking = true;
  player._watchStartup();
  tick(10000);
  assert.equal(player.startupStatus().reason, 'timeout');
  assert.equal(player._startupTimer, null);
  assert.equal(video.currentTime, 10);
});

test('超过观察期限才收到首片不能启动永久空转的定时器', (t) => {
  const tick = clock(t);
  const { player } = fixture(t);
  tick(11000);
  player._watchStartup();
  assert.equal(player._startupTimer, null);
});

test('原生路径没有seekable时只能观察，不能照搬HLS边界校正', (t) => {
  const tick = clock(t);
  const { player, video } = fixture(t);
  player._activePath = 'native';
  player.hls = null;
  player._rawUrl = player.current.url;
  player._watchStartup();
  tick(2000);
  assert.equal(player.startupStatus().path, 'native');
  assert.equal(player.startupStatus().nudged, false);
  assert.equal(video.currentTime, 10);
});

test('停止或销毁后取消帧回调，迟到帧不污染新载入', (t) => {
  clock(t);
  const { player, video } = fixture(t);
  let frame;
  let cancelled;
  video.requestVideoFrameCallback = (fn) => { frame = fn; return 7; };
  video.cancelVideoFrameCallback = (id) => { cancelled = id; };
  player._watchStartup();
  player.stop();
  assert.equal(cancelled, 7);
  assert.equal(player._startupTimer, null);
  player._phase = { t0: Date.now() };
  frame();
  assert.equal(player._phase.frame, undefined);
});

test('实际帧回调与playing、播放推进分别记录', (t) => {
  const tick = clock(t);
  const { player, video } = fixture(t);
  let frame;
  video.requestVideoFrameCallback = (fn) => { frame = fn; return 7; };
  video.cancelVideoFrameCallback = () => {};
  player._watchStartup();
  tick(200);
  frame();
  assert.equal(player.startupStatus().frame, 200);
  assert.equal(player.startupStatus().playing, null);
  assert.equal(player.startupStatus().motion, null);
});

test('网速角标在尚未playing时显示起播诊断，支持中英文和清空', (t) => {
  clock(t);
  const { player } = fixture(t);
  player._watchStartup();
  const el = { innerHTML: '' };
  const badge = new NetSpeed(el, player);
  setLang('zh');
  t.after(() => setLang('zh'));
  badge._render();
  assert.match(el.innerHTML, /有帧0\.0s/);
  assert.match(el.innerHTML, /开播—/);
  assert.match(el.innerHTML, /推进—/);
  assert.match(el.innerHTML, /连续缓冲 6\.0s/);
  assert.doesNotMatch(el.innerHTML, /undefined|NaN|\{seconds\}/);
  setLang('en');
  badge._render();
  assert.match(el.innerHTML, /Data 0\.0s/);
  assert.match(el.innerHTML, /Buffered, not advancing/);
  player.stop();
  badge.reset();
  assert.doesNotMatch(el.innerHTML, /Buffered|Moving|Data/);
});

test('状态栏每秒只更新时钟，不重建整条结构', () => {
  let html = '';
  let writes = 0;
  let clockText = '';
  const clock = {
    get textContent() { return clockText; },
    set textContent(v) { clockText = v; }
  };
  const el = {
    get innerHTML() { return html; },
    set innerHTML(v) { html = v; writes++; },
    querySelector: (sel) => (sel === '.sb-clock' ? clock : null),
    classList: { add() {}, remove() {}, contains: () => false }
  };
  const bar = new StatusBar(el);
  bar.setSource('测试源', 12);
  bar._render();
  assert.equal(writes, 1);
  assert.match(html, /测试源/);
  bar._render();
  assert.equal(writes, 1); // 时间前进也只改时钟文本
  assert.match(clockText, /^\d{2}:\d{2}:\d{2}$/);
  bar.setSource('另一个源', 5);
  bar._render();
  assert.equal(writes, 2);
  assert.match(html, /另一个源/);
});

function nativeFixture(t) {
  const f = fixture(t);
  f.player.hls = null;
  f.player._activePath = 'native';
  f.player._rawUrl = f.player.current.url;
  f.video.seekable = ranges([[0, 30]]);
  return f;
}

for (const readyState of [2, 3, 4]) {
  test(`原生HLS readyState=${readyState} 有缓冲却静止也不得seek`, (t) => {
    const tick = clock(t);
    const { player, video } = nativeFixture(t);
    video.readyState = readyState;
    video.currentTime = 11;
    player._watchStartup();
    tick(5000);
    assert.equal(video.currentTime, 11);
    assert.equal(player.startupStatus().nudged, false);
    assert.equal(player.startupStatus().motion, null);
  });
}

for (const [name, configure] of [
  ['未报告buffered', (p, v) => { v.buffered = ranges([]); }],
  ['buffered查询失败', (p, v) => { Object.defineProperty(v, 'buffered', { get() { throw Error('unsupported'); } }); }],
  ['未报告seekable', (p, v) => { v.seekable = ranges([]); }],
  ['seekable查询失败', (p, v) => { Object.defineProperty(v, 'seekable', { get() { throw Error('unsupported'); } }); }],
  ['seekable不含当前位置', (p, v) => { v.seekable = ranges([[10.01, 30]]); }],
  ['定位区间有空洞', (p, v) => { v.seekable = ranges([[0, 10.02], [10.04, 30]]); }],
  ['目标后定位余量不足', (p, v) => { v.seekable = ranges([[0, 12.01]]); }],
  ['缓冲不足', (p, v) => { v.buffered = ranges([[10, 10.4]]); }],
  ['目标后缓冲余量不足', (p, v) => { v.buffered = ranges([[10, 12.01]]); }],
  ['播放头落在缓冲空洞', (p, v) => { v.buffered = ranges([[0, 9], [10.01, 30]]); }],
  ['尚无当前帧', (p, v) => { v.readyState = 1; }],
  ['暂停', (p, v) => { v.paused = true; }],
  ['正在定位', (p, v) => { v.seeking = true; }],
  ['已结束', (p, v) => { v.ended = true; }],
  ['已出错', (p, v) => { v.error = { code: 3 }; }],
  ['回看', (p) => { p.mode = 'catchup'; }],
  ['非HLS媒体', (p) => { p._rawUrl = 'https://example.test/video.mp4'; }]
]) {
  test(`原生${name}不得猜测定位`, (t) => {
    const tick = clock(t);
    const { player, video } = nativeFixture(t);
    configure(player, video);
    player._watchStartup();
    tick(2000);
    assert.equal(video.currentTime, 10);
    assert.equal(player.startupStatus().nudged, false);
  });
}

test('原生首帧晚到后仍只观察真实推进，不执行seek', (t) => {
  const tick = clock(t);
  const { player, video } = nativeFixture(t);
  video.readyState = 1;
  video.buffered = ranges([]);
  player._watchStartup();
  tick(3000);
  video.readyState = 2;
  video.buffered = ranges([[10, 16]]);
  video.emit('loadeddata');
  tick(2000);
  assert.equal(video.currentTime, 10);
  assert.equal(player.startupStatus().nudged, false);
  assert.equal(player.startupStatus().motion, null);
});

test('原生playing不冒充起播成功，时间真实推进才通知界面', (t) => {
  const tick = clock(t);
  const { player, video } = nativeFixture(t);
  const states = [];
  let plays = 0;
  player.onStateChange = state => states.push(state);
  video.play = () => { plays++; return Promise.resolve(); };
  player._watchStartup();
  player._tryPlay();
  assert.equal(plays, 1);
  video.emit('playing');
  assert.deepEqual(states, ['playing']);
  assert.equal(player.startupStatus().motion, null);
  video.currentTime = 10.2;
  tick(200);
  assert.deepEqual(states, ['playing', 'startupmoving']);
  assert.equal(player.startupStatus().reason, 'moving');
  assert.equal(player._startupTimer, null);
  tick(4000);
  assert.deepEqual(states, ['playing', 'startupmoving']);
  assert.equal(video.currentTime, 10.2);
  assert.equal(player.startupStatus().nudged, false);
});

test('原生静止时绝不写currentTime', (t) => {
  const tick = clock(t);
  const { player, video } = nativeFixture(t);
  let attempts = 0;
  Object.defineProperty(video, 'currentTime', { get: () => 10, set() { attempts++; throw Error('unsupported'); } });
  player._watchStartup();
  tick(5000);
  assert.equal(attempts, 0);
  assert.equal(player.startupStatus().nudged, false);
  assert.equal(player.startupStatus().motion, null);
});

test('原生seek跳时不算推进，完成后保持观察且不再微调', (t) => {
  const tick = clock(t);
  const { player, video } = nativeFixture(t);
  const states = [];
  player.onStateChange = state => states.push(state);
  player._watchStartup();
  tick(800);
  video.seeking = true;
  video.emit('seeking');
  video.currentTime = 12;
  tick(400);
  video.seeking = false;
  video.emit('seeked');
  tick(1000);
  assert.equal(video.currentTime, 12);
  assert.equal(player.startupStatus().motion, null);
  assert.deepEqual(states, []);
});

test('原生直接播放从load后开始观察；停止释放观察器', (t) => {
  clock(t);
  const { player, video } = fixture(t);
  const calls = [];
  player.hls.destroy = () => calls.push('destroy');
  video.removeAttribute = () => calls.push('remove');
  video.load = () => { calls.push('load'); video.currentTime = 0; video.readyState = 0; video.error = null; };
  video.play = () => { calls.push('play'); return Promise.resolve(); };
  player.playLive({ name: 'Native', url: 'https://example.test/live.m3u8' }, 'native');
  assert.deepEqual(calls, ['destroy', 'remove', 'load', 'play']);
  assert.equal(player.startupStatus().path, 'native');
  assert.equal(player.startupStatus().data, null);
  assert.equal(player.startupStatus().fallback, null);
  assert.notEqual(player._startupTimer, null);
  player.stop();
  assert.equal(player._startupTimer, null);
  assert.equal(player.startupStatus(), null);
});

test('HLS回退重置呈帧/playing/推进，取消旧帧回调并单独计算原生观察期限', (t) => {
  const tick = clock(t);
  const { player, video } = fixture(t);
  const frames = [];
  const cancelled = [];
  video.requestVideoFrameCallback = fn => { frames.push(fn); return frames.length; };
  video.cancelVideoFrameCallback = id => cancelled.push(id);
  player._watchStartup();
  video.emit('playing');
  player._phase.frame = Date.now();
  player._phase.motion = Date.now();
  tick(9000);
  player._proxiedUrl = player.current.url;
  player._rawUrl = player.current.url;
  video.load = () => { video.currentTime = 0; video.readyState = 0; video.error = null; };
  const states = [];
  player.onStateChange = state => states.push(state);
  assert.equal(player._fallbackToNative('audio'), true);
  assert.equal(player.hls, null);
  assert.ok(cancelled.includes(1));
  frames[0]();
  video.emit('playing');
  const status = player.startupStatus();
  assert.equal(status.native, 9000);
  assert.equal(status.fallback, 'audio');
  assert.equal(status.frame, null);
  assert.equal(status.playing, null);
  assert.equal(status.motion, null);
  assert.deepEqual(states, ['nativefallback']);
  tick(2000);
  assert.notEqual(player._startupTimer, null);
  tick(8000);
  assert.equal(player._startupTimer, null);
  assert.equal(player._fallbackToNative(), false);
});

test('HLS已playing后回退，原生首播前的真实错误仍报告；残余无错误事件不报', (t) => {
  clock(t);
  const { player, video } = fixture(t);
  video.emit('playing');
  player._proxiedUrl = player.current.url;
  player._rawUrl = player.current.url;
  video.load = () => { video.error = null; video.readyState = 0; };
  player._fallbackToNative('media');
  const errors = [];
  player.onError = message => errors.push(message);
  video.emit('error');
  assert.equal(errors.length, 0);
  video.error = { code: 3 };
  video.emit('error');
  assert.equal(errors.length, 1);
  assert.equal(player.startupStatus().reason, 'error');
  assert.equal(player._startupTimer, null);
});

test('原生错误与时间推进同一轮出现，不能将错误标为起播成功', (t) => {
  const tick = clock(t);
  const { player, video } = nativeFixture(t);
  player._watchStartup();
  video.currentTime = 10.2;
  video.error = { code: 3 };
  tick(200);
  assert.equal(player.startupStatus().reason, 'error');
  assert.equal(player.startupStatus().motion, null);
});

test('原生换台取消观察和帧回调，旧回调不得污染新频道', (t) => {
  clock(t);
  const { player, video } = nativeFixture(t);
  let frame;
  video.requestVideoFrameCallback = fn => { frame = fn; return 1; };
  video.cancelVideoFrameCallback = () => {};
  player._watchStartup();
  const oldFrame = frame;
  video.load = () => { video.readyState = 0; video.currentTime = 0; };
  player.playLive({ name: 'New', url: 'https://example.test/new.m3u8' }, 'native');
  oldFrame();
  assert.equal(player.startupStatus().frame, null);
  assert.equal(player.startupStatus().motion, null);
  assert.equal(player.current.channel.name, 'New');
});

test('原生诊断标明路径和回退原因，未报告缓冲不伪装成0秒', (t) => {
  clock(t);
  const { player, video } = nativeFixture(t);
  player._phase.native = Date.now();
  player._phase.fallback = 'codec';
  video.buffered = ranges([]);
  player._watchStartup();
  const el = { innerHTML: '' };
  const badge = new NetSpeed(el, player);
  setLang('zh');
  t.after(() => setLang('zh'));
  badge._render();
  assert.match(el.innerHTML, /原生 ← hls.js \(编码错误\)/);
  assert.match(el.innerHTML, /原生未报告缓冲/);
  assert.doesNotMatch(el.innerHTML, /连续缓冲 0|undefined|NaN/);
  setLang('en');
  badge._render();
  assert.match(el.innerHTML, /Native ← hls.js \(codec error\)/);
  assert.match(el.innerHTML, /Native buffer not reported/);
});

test('回退后迟到的HLS清单、档位和编码回调不得再启动或污染原生播放', (t) => {
  clock(t);
  const { player, video } = fixture(t);
  for (const name of ['self', 'window']) {
    const old = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { configurable: true, value: globalThis });
    t.after(() => old ? Object.defineProperty(globalThis, name, old) : delete globalThis[name]);
  }
  t.mock.method(Hls, 'isSupported', () => true);
  t.mock.method(Hls.prototype, 'attachMedia', () => {});
  t.mock.method(Hls.prototype, 'loadSource', () => {});
  const originalOn = Hls.prototype.on;
  const handlers = new Map();
  t.mock.method(Hls.prototype, 'on', function(event, callback, ...args) {
    handlers.set(event, callback);
    return originalOn.call(this, event, callback, ...args);
  });
  player._destroyHls();
  player.playLive({ name: 'HLS', url: 'https://example.test/live.m3u8' }, 'hls');
  const old = player.hls;
  player._fallbackToNative('media');
  let plays = 0;
  video.play = () => { plays++; return Promise.resolve(); };
  old.startLoad = () => assert.fail('已销毁的HLS不能加载');
  handlers.get(Hls.Events.MANIFEST_PARSED)();
  handlers.get(Hls.Events.LEVEL_LOADED)(null, { details: { live: true, fragments: [{}] } });
  handlers.get(Hls.Events.BUFFER_CODECS)(null, { video: { codec: 'stale' } });
  handlers.get(Hls.Events.LEVEL_SWITCHED)(null, { level: 0 });
  assert.equal(plays, 0);
  assert.equal(player._phase.manifest, undefined);
  assert.notEqual(player.mediaInfo.videoCodec, 'stale');
  assert.equal(player.activePath(), 'native');
});

test('原生回退重新启动失败看门狗，保留总耗时且清除旧waiting定时器', async () => {
  const source = await readFile(new URL('../src/main.js', import.meta.url), 'utf8');
  const a = source.indexOf('function beginLoading(');
  const b = source.indexOf('function endLoading()', a);
  const c = source.indexOf('player.onStateChange =');
  const d = source.indexOf('\n};', c) + 3;
  const timers = new Map();
  const cleared = [];
  const shown = [];
  let id = 10;
  const context = vm.createContext({
    player: {}, zapStarting: false, zapStartAt: 1000, startWatchdog: null, stallTimer: 5,
    START_TIMEOUT_MS: 12000, onStartTimeout() {}, netSpeed: { reset() {} },
    loading: value => shown.push(value),
    setTimeout: (fn, ms) => { timers.set(++id, { fn, ms }); return id; },
    clearTimeout: timer => { cleared.push(timer); timers.delete(timer); }
  });
  vm.runInContext(source.slice(a, b) + '\n' + source.slice(c, d), context);
  context.player.onStateChange('nativefallback');
  assert.equal(context.zapStarting, true);
  assert.equal(context.zapStartAt, 1000);
  assert.ok(cleared.includes(5));
  assert.equal(timers.get(context.startWatchdog).ms, 12000);
  assert.deepEqual(shown, [true]);
});

test('原生首个playing保持起播遮罩，真实推进后才结束；HLS仍由playing结束', async () => {
  const source = await readFile(new URL('../src/main.js', import.meta.url), 'utf8');
  const c = source.indexOf('player.onStateChange =');
  const d = source.indexOf('\n};', c) + 3;
  const shown = [];
  const startup = [];
  let path = 'native';
  const sandbox = {
    player: {
      activePath: () => path,
      warmStatus: () => ({ ok: true }),
      startupPhases: () => null
    },
    zapStarting: true,
    zapStartAt: 1000,
    stallTimer: null,
    netSpeed: { setStartupMs: (...args) => startup.push(args) },
    rememberPlayingSource() {},
    loading: value => shown.push(value),
    endLoading: () => { sandbox.zapStarting = false; shown.push(false); },
    setTimeout() { assert.fail('起播阶段不能启动播放中waiting防抖'); }
  };
  const context = vm.createContext(sandbox);
  vm.runInContext(source.slice(c, d), context);

  context.player.onStateChange('playing');
  assert.equal(context.zapStarting, true);
  assert.deepEqual(shown, []);
  assert.equal(startup.length, 0);

  context.player.onStateChange('waiting');
  assert.deepEqual(shown, [true]);
  context.player.onStateChange('startupmoving');
  assert.equal(context.zapStarting, false);
  assert.deepEqual(shown, [true, false]);
  assert.equal(startup.length, 1);

  context.zapStarting = true;
  context.zapStartAt = 2000;
  path = 'hls';
  context.player.onStateChange('playing');
  assert.equal(context.zapStarting, false);
  assert.equal(startup.length, 2);
});

function nativeAutoFixture(t) {
  const f = nativeFixture(t);
  for (const name of ['self', 'window']) {
    const old = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { configurable: true, value: globalThis });
    t.after(() => old ? Object.defineProperty(globalThis, name, old) : delete globalThis[name]);
  }
  t.mock.method(Hls, 'isSupported', () => true);
  t.mock.method(Hls.prototype, 'attachMedia', () => {});
  t.mock.method(Hls.prototype, 'loadSource', () => {});
  f.player._decoder = 'auto';
  f.player._proxiedUrl = f.player._rawUrl;
  f.video.removeAttribute = () => { f.video.src = ''; };
  f.video.load = () => { f.video.currentTime = 0; f.video.readyState = 0; f.video.error = null; };
  return f;
}

for (const readyState of [0, 4]) {
  test(`自动档原生R${readyState}无推进超时只尝试一次hls.js`, (t) => {
    const tick = clock(t);
    const { player, video } = nativeAutoFixture(t);
    const states = [];
    const errors = [];
    player.onStateChange = state => states.push(state);
    player.onError = message => errors.push(message);
    player._nativeUrls = new Set([player._rawUrl]);
    player._watchStartup();
    video.readyState = readyState;
    video.emit('playing');
    assert.equal(player._playedOnce, false, '静止首帧不能冒充播放成功');
    tick(9800);
    assert.equal(player.activePath(), 'native');
    tick(200);
    assert.equal(player.activePath(), 'hls');
    assert.ok(player.hls);
    assert.equal(player._triedNativeFallback, true);
    assert.equal(player._nativeUrls.has(player._rawUrl), false);
    assert.equal(player._phase.t0, 110000, '新管线需要独立起播观察期限');
    assert.equal(player._startupTimer, null);
    assert.equal(video.error, null);
    assert.equal(errors.length, 0);
    assert.equal(states.at(-1), 'hlsfallback');
    assert.equal(player._nativeStartupFailed(), false);
    assert.equal(player._fallbackToNative('codec'), false);
  });
}

for (const code of [2, 3, 4]) {
  test(`自动档原生首播错误${code}可试hls.js且清除旧媒体错误`, (t) => {
    clock(t);
    const { player, video } = nativeAutoFixture(t);
    const errors = [];
    player.onError = message => errors.push(message);
    player._watchStartup();
    video.error = { code };
    video.emit('error');
    assert.equal(player.activePath(), 'hls');
    assert.ok(player.hls);
    assert.equal(video.error, null);
    assert.equal(errors.length, 0);
    assert.equal(player._nativeReloadTimer, null);
  });
}

for (const [name, configure] of [
  ['显式原生档', p => { p._decoder = 'native'; }],
  ['已从hls.js回退', p => { p._triedNativeFallback = true; }],
  ['非HLS流', p => { p._rawUrl = 'https://example.test/live.ts'; }],
  ['MSE不可用', () => { Hls.isSupported = () => false; }]
]) {
  test(`${name}原生超时仅报错一次，不切解码器`, (t) => {
    const tick = clock(t);
    const { player, video } = nativeAutoFixture(t);
    configure(player);
    const errors = [];
    player.onError = message => errors.push(message);
    player._watchStartup();
    tick(10000);
    assert.equal(player.activePath(), 'native');
    assert.equal(player.hls, null);
    assert.equal(player.startupStatus().reason, 'timeout');
    assert.equal(player._startupTimer, null);
    assert.equal(video.paused, true);
    assert.equal(errors.length, 1);
    tick(10000);
    assert.equal(errors.length, 1);
  });
}

test('原生重连无数据超时交给上层，不继续静默等待', (t) => {
  const tick = clock(t);
  const { player, video } = nativeAutoFixture(t);
  player._triedNativeFallback = true;
  player._startNative(player._rawUrl, 'reconnect');
  const errors = [];
  player.onError = message => errors.push(message);
  tick(10000);
  assert.equal(errors.length, 1);
  assert.equal(player.startupStatus().reason, 'timeout');
  assert.equal(video.paused, true);
});

test('回看原生超时不切hls.js或重置节目位置', (t) => {
  const tick = clock(t);
  const { player, video } = nativeAutoFixture(t);
  player.mode = 'catchup';
  const errors = [];
  player.onError = message => errors.push(message);
  player._watchStartup();
  tick(10000);
  assert.equal(player.activePath(), 'native');
  assert.equal(video.currentTime, 10);
  assert.equal(errors.length, 0);
});

test('原生在超时采样同时已有真实推进时应判为成功', (t) => {
  const tick = clock(t);
  const { player, video } = nativeAutoFixture(t);
  const errors = [];
  player.onError = message => errors.push(message);
  player._watchStartup();
  tick(9800);
  video.currentTime = 10.2;
  tick(200);
  assert.equal(player.activePath(), 'native');
  assert.equal(player._playedOnce, true);
  assert.equal(player.startupStatus().reason, 'moving');
  assert.equal(errors.length, 0);
});

test('原生反向兜底后hls.js致命编码错误仍必须报告，不再静默吞错', (t) => {
  const tick = clock(t);
  const { player, video } = nativeAutoFixture(t);
  const originalOn = Hls.prototype.on;
  let errorHandler;
  t.mock.method(Hls.prototype, 'on', function(event, callback, context) {
    if (event === Hls.Events.ERROR && context === undefined) errorHandler = callback;
    return originalOn.call(this, event, callback, context);
  });
  const errors = [];
  player.onError = message => errors.push(message);
  video.canPlayType = () => 'probably';
  player._watchStartup();
  tick(10000);
  assert.equal(player.activePath(), 'hls');
  errorHandler(null, { fatal: true, type: Hls.ErrorTypes.MEDIA_ERROR, details: 'bufferAddCodecError' });
  assert.equal(errors.length, 1);
  assert.equal(player.hls, null);
  assert.equal(player.activePath(), 'hls', '不能再踢回原生');
  errorHandler(null, { fatal: true, details: 'bufferAddCodecError' });
  assert.equal(errors.length, 1, '销毁后的迟到HLS回调应被忽略');
});

test('原生失败通知上层切备用源后，旧观察器不影响新频道', (t) => {
  const tick = clock(t);
  const { player, video } = nativeAutoFixture(t);
  player._decoder = 'native';
  player.onError = () => player.playLive({ name: 'Backup', url: 'https://example.test/backup.m3u8' }, 'native');
  player._watchStartup();
  tick(10000);
  assert.equal(player.current.channel.name, 'Backup');
  assert.equal(player._startup.done, false);
  video.paused = false;
  video.currentTime = 0.2;
  tick(200);
  assert.equal(player.startupStatus().reason, 'moving');
  assert.equal(player._startupTimer, null);
});

test('原生反向兜底重新给HLS看门狗完整期限且保留总起播耗时', async () => {
  const source = await readFile(new URL('../src/main.js', import.meta.url), 'utf8');
  const a = source.indexOf('function beginLoading(');
  const b = source.indexOf('function endLoading()', a);
  const c = source.indexOf('player.onStateChange =');
  const d = source.indexOf('\n};', c) + 3;
  let deadline;
  const context = vm.createContext({
    player: {}, zapStarting: true, zapStartAt: 1000, startWatchdog: 5, stallTimer: 6,
    START_TIMEOUT_MS: 12000, onStartTimeout() {}, netSpeed: { reset() {} },
    loading() {}, clearTimeout() {},
    setTimeout: (fn, ms) => { deadline = ms; return 7; }
  });
  vm.runInContext(source.slice(a, b) + '\n' + source.slice(c, d), context);
  context.player.onStateChange('hlsfallback');
  assert.equal(context.zapStartAt, 1000);
  assert.equal(context.zapStarting, true);
  assert.equal(context.startWatchdog, 7);
  assert.equal(deadline, 12000);
});

test('原生首帧后主动暂停不触发失败，恢复后仍有未耗完的等待时间', (t) => {
  const tick = clock(t);
  const { player, video } = nativeAutoFixture(t);
  const errors = [];
  player._decoder = 'native';
  player.onError = message => errors.push(message);
  player._watchStartup();
  tick(2000);
  video.paused = true;
  tick(20000);
  assert.equal(player._startup.done, false);
  assert.equal(errors.length, 0);
  video.paused = false;
  tick(7800);
  assert.equal(errors.length, 0);
  tick(200);
  assert.equal(errors.length, 1);
});

test('原生超时后的迟到error和waiting不重复提示或重开转圈', (t) => {
  const tick = clock(t);
  const { player, video } = nativeAutoFixture(t);
  const errors = [];
  const states = [];
  player._decoder = 'native';
  player.onError = message => errors.push(message);
  player.onStateChange = state => states.push(state);
  player._watchStartup();
  tick(10000);
  video.error = { code: 4 };
  video.emit('error');
  video.emit('waiting');
  assert.equal(errors.length, 1);
  assert.deepEqual(states, []);
});

test('原生无数据且play失败保持paused也必须超时报错', (t) => {
  const tick = clock(t);
  const { player, video } = nativeAutoFixture(t);
  player._decoder = 'native';
  video.readyState = 0;
  video.paused = true;
  const errors = [];
  player.onError = message => errors.push(message);
  player._watchStartup();
  tick(10000);
  assert.equal(errors.length, 1);
});

test('上层看门狗不把已就绪媒体的暂停误判为坏源，但无数据仍报错', async () => {
  const source = await readFile(new URL('../src/main.js', import.meta.url), 'utf8');
  const a = source.indexOf('function onStartTimeout()');
  const b = source.indexOf('\n}', a) + 2;
  let attempts = 0;
  const context = vm.createContext({
    player: { video: { paused: true, readyState: 4, error: null } },
    startWatchdog: null, START_TIMEOUT_MS: 12000, zapStarting: true, stallTimer: null,
    setTimeout: () => 7, clearTimeout() {}, loading() {}, toast() {}, t: key => key,
    tryFailover() { attempts++; return false; }
  });
  vm.runInContext(source.slice(a, b), context);
  context.onStartTimeout();
  assert.equal(attempts, 0);
  assert.equal(context.startWatchdog, 7);
  context.player.video.readyState = 0;
  context.onStartTimeout();
  assert.equal(attempts, 1);
  assert.equal(context.zapStarting, false);
});
