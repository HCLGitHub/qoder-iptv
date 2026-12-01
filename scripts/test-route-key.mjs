// Run: node --test scripts/test-route-key.mjs
// 路由键：原生起播超时的记忆按「网关 + 路径首段」归并，不依赖具体频道地址。
import test from 'node:test';
import assert from 'node:assert/strict';
import { routeKey } from '../src/core/util.js';

test('channels under the same gateway path share a route key', () => {
  assert.equal(routeKey('http://gw.test:8080/live/ch1/index.m3u8?token=1'), 'http://gw.test:8080/live');
  assert.equal(routeKey('http://gw.test:8080/live/ch2/index.m3u8?output=ts'), 'http://gw.test:8080/live');
  assert.equal(routeKey('https://other.test/ch9.m3u8'), 'https://other.test'); // 路径只有一层
  assert.equal(routeKey('https://gw.test/live'), 'https://gw.test/live');
});

test('special schemes keep protocol and host apart instead of sharing origin null', () => {
  assert.equal(routeKey('udp://239.0.0.1:5140'), 'udp://239.0.0.1:5140');
  assert.equal(routeKey('rtmp://rt.test/app/stream'), 'rtmp://rt.test/app');
});

test('invalid or empty urls have no route key', () => {
  assert.equal(routeKey(''), '');
  assert.equal(routeKey('not a url'), '');
  assert.equal(routeKey(null), '');
});
