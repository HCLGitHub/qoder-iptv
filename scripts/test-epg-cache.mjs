// Run: node --test scripts/test-epg-cache.mjs
// 指南缓存的分块打包，以及无 IndexedDB 环境下的 localStorage 兜底。
import test from 'node:test';
import assert from 'node:assert/strict';
import { packGuide, unpackGuide, getGuideCache, putGuideCache } from '../src/core/epgCache.js';

function fakeStorage(t) {
  const data = Object.create(null);
  const storage = {
    get length() { return Object.keys(data).length; },
    key: (i) => Object.keys(data)[i] ?? null,
    getItem: (k) => (k in data ? data[k] : null),
    setItem: (k, v) => { data[k] = String(v); },
    removeItem: (k) => { delete data[k]; }
  };
  const old = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, writable: true, value: storage });
  t.after(() => {
    if (old) Object.defineProperty(globalThis, 'localStorage', old);
    else delete globalThis.localStorage;
  });
  return storage;
}

test('packed guide round-trips channels and programmes without losing entries', () => {
  const channels = Array.from({ length: 1201 }, (_, i) => ({ id: 'c' + i, name: 'C' + i, icon: '' }));
  const programmes = Array.from({ length: 1000 }, (_, i) => ['c' + i, [{ start: i, stop: i + 1, title: 'P' + i, desc: '' }]]);
  const packed = packGuide({ channels, programmes });
  assert.equal(packed.channels.length, 3); // 500 + 500 + 201
  assert.equal(packed.programmes.length, 2);
  assert.equal(typeof packed.channels[0], 'string'); // 存的是字符串，不展开对象图
  const out = unpackGuide(packed);
  assert.deepEqual(out.channels, channels);
  assert.deepEqual(out.programmes, programmes);
});

test('empty guide packs to zero blocks and unpacks to empty lists', () => {
  const packed = packGuide({});
  assert.deepEqual(packed, { channels: [], programmes: [] });
  assert.deepEqual(unpackGuide(packed), { channels: [], programmes: [] });
});

test('without IndexedDB the guide cache falls back to localStorage semantics', async (t) => {
  const storage = fakeStorage(t);
  const data = { channels: [{ id: 'tv', name: 'TV' }], programmes: [['tv', [{ start: 1, stop: 2, title: 'A' }]]] };
  putGuideCache('https://epg.test/a', data, 60000);
  // 兜底是同步写入，load() 返回时缓存已经就位
  const stored = JSON.parse(storage.getItem('iptv:epg:https://epg.test/a'));
  assert.equal(stored.data.programmes[0][1][0].title, 'A');
  const rec = await getGuideCache('https://epg.test/a');
  assert.deepEqual(rec.data, data);
  assert.ok(rec.expire > Date.now());
  assert.equal(await getGuideCache('https://epg.test/missing'), null);
});
