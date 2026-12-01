// 运行：node --test scripts/test-media-option.mjs
// 覆盖原生 HLS 的 mediaOption 注入与 OSD 的 HDR/DV/Atmos 标签；不连接任何网络。
import test from 'node:test';
import assert from 'node:assert/strict';
import { Player } from '../src/player/Player.js';
import { Osd } from '../src/player/osd.js';

class FakeVideo {
  constructor() {
    this.currentTime = 0;
    this.readyState = 0;
    this.paused = true;
    this.videoWidth = 0;
    this.videoHeight = 0;
    this.listeners = new Map();
    this.classList = { remove() {}, add() {} };
    this.firstChild = null;
    this.src = undefined;
  }
  get buffered() {
    return { length: 0, start: () => 0, end: () => 0 };
  }
  addEventListener(event, fn) {
    this.listeners.set(event, (this.listeners.get(event) || []).concat(fn));
  }
  removeEventListener() {}
  pause() { this.paused = true; }
  play() { this.paused = false; return Promise.resolve(); }
  load() {}
  removeAttribute(name) { if (name === 'src') this.src = undefined; }
  canPlayType() { return ''; }
  appendChild(el) { this.firstChild = el; return el; }
  removeChild(el) { if (this.firstChild === el) this.firstChild = null; return el; }
}

function fakeDoc() {
  const made = [];
  return {
    made,
    createElement(tag) {
      const el = {
        tag,
        attrs: {},
        setAttribute(k, v) { this.attrs[k] = v; }
      };
      made.push(el);
      return el;
    }
  };
}

function makePlayer(video) {
  const p = new Player(video);
  p._clearStartup(); // 构造器里的起播轮询与这些用例无关
  return p;
}

test('原生 HLS 起播注入 mediaOption，放开 ABR 到 4K', () => {
  const video = new FakeVideo();
  video.ownerDocument = fakeDoc();
  const p = makePlayer(video);
  p._rawUrl = 'https://media.test/live/chan.m3u8';
  p._setNativeSource('https://media.test/live/chan.m3u8');

  const made = video.ownerDocument.made;
  assert.equal(made.length, 1);
  assert.equal(made[0].tag, 'source');
  assert.equal(made[0].attrs.src, 'https://media.test/live/chan.m3u8');
  assert.match(made[0].attrs.type, /^application\/vnd\.apple\.mpegurl;mediaOption=/);
  const opt = JSON.parse(decodeURI(made[0].attrs.type.split('mediaOption=')[1]));
  assert.deepEqual(opt.option.adaptiveStreaming, {
    maxWidth: 3840,
    maxHeight: 2160,
    adaptiveResolution: true,
    seamlessPlay: true
  });
  assert.equal(video.firstChild, made[0]);
});

test('非 HLS 原生起播仍用 src 属性，不建 source 子节点', () => {
  const video = new FakeVideo();
  video.ownerDocument = fakeDoc();
  const p = makePlayer(video);
  p._rawUrl = 'https://media.test/live/chan.ts';
  p._setNativeSource('https://media.test/live/chan.ts');

  assert.equal(video.src, 'https://media.test/live/chan.ts');
  assert.equal(video.ownerDocument.made.length, 0);
  assert.equal(video.firstChild, null);
});

test('切到 hls.js 前清掉残留的 source 子节点', () => {
  const video = new FakeVideo();
  video.ownerDocument = fakeDoc();
  const p = makePlayer(video);
  p._rawUrl = 'https://media.test/a.m3u8';
  p._setNativeSource('https://media.test/a.m3u8');
  assert.ok(video.firstChild);

  p._clearNativeSource();
  assert.equal(video.firstChild, null);
  assert.equal(video.src, undefined);
});

test('清单解析出 Dolby Vision 与 Atmos', () => {
  const p = makePlayer(new FakeVideo());
  p._readManifestVideoInfo({
    levels: [{ videoRange: 'PQ', attrs: { 'VIDEO-RANGE': 'PQ', 'SUPPLEMENTAL-CODECS': 'dvh1.05.06/db4' } }],
    audioTracks: [{ channels: '16/JOC' }]
  });
  assert.equal(p.mediaInfo.videoRange, 'DV');
  assert.equal(p.mediaInfo.atmos, true);
});

test('HLG 与普通 SDR 清单', () => {
  const hlg = makePlayer(new FakeVideo());
  hlg._readManifestVideoInfo({ levels: [{ videoRange: 'HLG' }], audioTracks: [] });
  assert.equal(hlg.mediaInfo.videoRange, 'HLG');
  assert.equal(hlg.mediaInfo.atmos, false);

  const sdr = makePlayer(new FakeVideo());
  sdr._readManifestVideoInfo({
    levels: [{ videoRange: 'SDR', attrs: { CODECS: 'hvc1.2.4.L120.B0' } }],
    audioTracks: [{ channels: '6' }]
  });
  assert.equal(sdr.mediaInfo.videoRange, '');
  assert.equal(sdr.mediaInfo.atmos, false);
});

test('OSD 标签：4K + DV + Atmos', () => {
  const osd = new Osd({ querySelector: () => null });
  osd.mediaInfo = {
    width: 3840, height: 2160, videoCodec: 'hvc1.1.6.L150.90',
    audioCodec: 'ec-3', videoRange: 'DV', atmos: true
  };
  const html = osd._fmtHtml();
  assert.match(html, /tag-4k/);
  assert.match(html, />4K</);
  assert.match(html, /tag-hdr/);
  assert.match(html, />DV</);
  assert.match(html, /Atmos/);

  osd.mediaInfo.videoRange = 'PQ';
  assert.match(osd._fmtHtml(), />HDR</);
  osd.mediaInfo.videoRange = 'HLG';
  assert.match(osd._fmtHtml(), />HLG</);
  osd.mediaInfo.videoRange = '';
  assert.doesNotMatch(osd._fmtHtml(), /tag-hdr/);
});
